import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common"
import * as crypto from "crypto"
import { PrismaService } from "../prisma/prisma.service"
import { AIService } from "../ai/ai.service"
import { IntegrationsService, appUrl } from "../integrations/integrations.service"
import { logActivity } from "../triage/activity"
import { toFixPrompt } from "../reports/formats"
import * as GH from "../integrations/github"
import { applyEdits, bugHints, pickFiles } from "./pick-files"
import { aiOffReason } from "../ai/config"
import { hit } from "../ops/rate-limit"
import type { FixAnswer } from "../ai/schema"

@Injectable()
export class AiFixService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AIService,
    private readonly integrations: IntegrationsService,
  ) {}

  async openFixPr(workspaceId: string, userId: string, reportId: string, repoArg?: string) {
    const off = aiOffReason("fix")
    if (off) throw new ServiceUnavailableException(off)
    const report = await this.prisma.bugReport.findFirst({ where: { id: reportId, workspaceId } })
    if (!report) throw new NotFoundException("Report not found")
    // One fix at a time per bug: a double click or a retry must not open two pull requests.
    const lockKey = `ai-fix-lock:${reportId}`
    if ((await hit(this.prisma, lockKey, 300)) > 1)
      throw new ConflictException("BugSnap is already writing a fix for this bug. Wait a minute and check its activity.")
    try {
      return await this.writeAndOpen(workspaceId, userId, report, repoArg)
    } finally {
      await this.prisma.rateCounter.delete({ where: { key: lockKey } }).catch(() => undefined)
    }
  }

  private async writeAndOpen(
    workspaceId: string,
    userId: string,
    report: NonNullable<Awaited<ReturnType<PrismaService["bugReport"]["findFirst"]>>>,
    repoArg?: string,
  ) {
    const reportId = report.id
    const gh = await this.integrations.get(workspaceId, "github")
    if (!gh) throw new BadRequestException("Connect GitHub first (Integrations page)")
    const installationId = String((gh.config as Record<string, unknown>).installationId)
    const repo = repoArg || ((gh.config as Record<string, unknown>).defaultRepo as string | undefined)
    if (!repo) throw new BadRequestException("Pick a default repository on the Integrations page")

    const perms = await GH.installationPermissions(installationId)
    if (perms.contents !== "write" || perms.pull_requests !== "write") {
      throw new ConflictException(
        "BugSnap's GitHub app needs permission to open pull requests. Accept the new permissions on GitHub (Settings > Applications > BugSnap Bug Reports), then try again.",
      )
    }

    const { defaultBranch } = await GH.repoInfo(installationId, repo)
    const { headSha, files } = await GH.listFiles(installationId, repo, defaultBranch)
    const info = (report.browserInfo ?? {}) as { logs?: { message?: string; data?: Record<string, unknown> }[]; page?: { url?: string } }
    const texts = [
      report.url ?? "",
      info.page?.url ?? "",
      ...(info.logs ?? []).flatMap((l) => [l.message ?? "", String(l.data?.stack ?? ""), String(l.data?.url ?? "")]),
    ]
    const chosen = pickFiles(files, bugHints(texts))
    if (!chosen.length) throw new BadRequestException(`Could not find source files in ${repo} to look at`)
    const contents: Record<string, string> = {}
    const shas: Record<string, string> = {}
    for (const f of chosen) {
      const r = await GH.readFile(installationId, repo, f.path, defaultBranch)
      contents[f.path] = r.text
      shas[f.path] = r.sha
    }

    const bugText = toFixPrompt(report, appUrl())
    let answer: FixAnswer | null = null
    let applied: ReturnType<typeof applyEdits> | null = null
    let feedback = ""
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.ai.generateFix({ workspaceId, userId, reportId, bugText, files: contents, feedback, budgetMs: 100_000 })
      if ("error" in res) throw new ConflictException(res.error)
      answer = res.answer
      if (!answer.edits.length) throw new ConflictException(`The AI could not find a safe fix: ${answer.summary ?? "no explanation"}`)
      applied = applyEdits(contents, answer.edits)
      if (applied.ok) break
      feedback = `\n\n## Your previous answer could not be applied\n${applied.error}. Copy "find" text exactly from the files above.`
    }
    if (!answer || !applied?.ok)
      throw new ConflictException(`The AI's change did not apply cleanly${applied && !applied.ok ? `: ${applied.error}` : ""}. Try again or fix it by hand.`)

    const branch = `bugsnap/fix-bug-${report.number ?? "x"}-${crypto.randomBytes(2).toString("hex")}`
    await GH.createBranch(installationId, repo, branch, headSha)
    const message = `Fix BUG-${report.number}: ${report.title}`.slice(0, 120)
    for (const [path, text] of Object.entries(applied.changed)) await GH.writeFile(installationId, repo, branch, path, text, shas[path], message)

    const body = [
      `Fixes BUG-${report.number}`,
      "",
      `**What changed:** ${answer.summary ?? ""}`,
      `**Root cause:** ${answer.rootCause ?? "see the bug report"}`,
      `**AI confidence:** ${answer.confidence ?? "unknown"}`,
      "",
      `Files: ${Object.keys(applied.changed)
        .map((p) => `\`${p}\``)
        .join(", ")}`,
      "",
      `[BUG-${report.number} in BugSnap](${appUrl()}/dashboard/reports/${report.id}): video, steps, console and network.`,
      "",
      "---",
      "Written by BugSnap AI as a draft. Please review it before merging. If the BugSnap verify workflow is set up, it replays the bug on this pull request and reports whether it is really fixed.",
    ].join("\n")
    const pr = await GH.openPullRequest(installationId, repo, branch, defaultBranch, `Fix BUG-${report.number}: ${report.title}`.slice(0, 200), body)
    const key = `${repo}#${pr.number}`
    await this.prisma.reportLink.upsert({
      where: { provider_externalId: { provider: "github", externalId: key } },
      create: { reportId, provider: "github", externalId: key, key, url: pr.url, state: "draft PR" },
      update: { url: pr.url, state: "draft PR" },
    })
    if (report.status === "OPEN") await this.prisma.bugReport.update({ where: { id: reportId }, data: { status: "IN_PROGRESS" } })
    await logActivity(this.prisma, reportId, userId, "ai_fix", { key, url: pr.url, files: Object.keys(applied.changed), confidence: answer.confidence })
    return { url: pr.url, number: pr.number, repo, branch, files: Object.keys(applied.changed), summary: answer.summary, confidence: answer.confidence }
  }
}

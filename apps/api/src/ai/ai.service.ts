import { Injectable, Logger } from "@nestjs/common"
import * as fs from "fs/promises"
import * as path from "path"
import { PrismaService } from "../prisma/prisma.service"
import { SettingsService } from "../settings/settings.service"
import { hit } from "../ops/rate-limit"
import { aiConfig, aiOffReason, estimateCostUsd, type AiFeature } from "./config"
import { isBlobUrl, isOwnUpload, mimeFor, resolveUploadPath, type CapturedLog, type PageContext } from "./context"
import { asData, cleanUntrusted } from "./guard"
import { generateStructured, geminiTransport, type ModelTransport, type Outcome, type Part } from "./llm"
import { FIX_PROMPT, WRITEUP_PROMPT } from "./prompts"
import { validateFix, type BugAnalysis, type FixAnswer } from "./schema"
import { runWriteup } from "./writeup"

export type { BugAnalysis } from "./schema"

export interface AnalysisInput {
  workspaceId: string
  userId?: string | null
  reportId?: string
  /** How long to keep trying busy models (ms). Default 45s. */
  budgetMs?: number
  /** What the reporter wrote (website widget). */
  note?: string
  screenshots: string[]
  logs?: CapturedLog[]
  page?: PageContext
  durationSeconds?: number
}

export type AnalysisResult =
  | { analysis: BugAnalysis; model?: string; promptVersion: string; notes: string[] }
  | { analysis: null; error: string; notes?: string[] }

/** What every AI call writes to ai_calls. No prompt text, no answer, no personal data. */
interface CallLog {
  workspaceId: string
  userId?: string | null
  reportId?: string
  feature: AiFeature
  promptVersion: string
  keySource: "shared" | "own" | "none"
  outcome: Outcome | "off" | "capped" | "no_key" | "no_input"
  reason?: string
  model?: string
  attempts?: number
  latencyMs?: number
  inputTokens?: number
  outputTokens?: number
  flags?: string[]
}

const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
const BUSY = 'The AI is busy right now. Your report is saved. Use "Generate AI write-up" to try again in a minute.'

/** Plain, calm messages for the report page. Keyed by outcome. */
const USER_MESSAGES: Partial<Record<CallLog["outcome"], string>> = {
  busy: BUSY,
  timeout: BUSY,
  no_models: BUSY,
  error: "The AI could not write this one. Your report is saved and you can edit it by hand.",
  invalid_output: "The AI answer could not be used. Your report is saved; try again or edit it by hand.",
  key_rejected: "The Gemini API key was rejected. Check it in Settings.",
}

@Injectable()
export class AIService {
  private readonly logger = new Logger(AIService.name)
  private readonly uploadDir = path.join(process.cwd(), "uploads")
  /** Tests and evals can swap the transport (fake model, no network). */
  transportFor: (key: string) => ModelTransport = geminiTransport

  constructor(
    private readonly settingsService: SettingsService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Checks before any model call: kill switch, per-workspace and per-user caps, an API key.
   * Every refusal is logged too, so the usage view shows why AI did not run.
   */
  private async gate(feature: AiFeature, base: Omit<CallLog, "keySource" | "outcome">): Promise<{ key: string; shared: boolean } | { error: string }> {
    const off = aiOffReason(feature)
    if (off) {
      await this.record({ ...base, keySource: "none", outcome: "off" })
      return { error: off }
    }
    const cfg = aiConfig()
    const day = await hit(this.prisma, `ai-cap:workspace:${base.workspaceId}`, 86_400).catch(() => 0)
    const hour = base.userId ? await hit(this.prisma, `ai-cap:user:${base.userId}`, 3_600).catch(() => 0) : 0
    if (day > cfg.dailyCallsPerWorkspace || hour > cfg.hourlyCallsPerUser) {
      await this.record({ ...base, keySource: "none", outcome: "capped" })
      return { error: "This workspace reached its AI limit for today. Your report is saved; the AI can write it tomorrow." }
    }
    const pick = await this.settingsService.pickGeminiKey(base.workspaceId)
    if (pick.key === null) {
      await this.record({ ...base, keySource: "none", outcome: "no_key", reason: pick.reason.slice(0, 120) })
      return { error: pick.reason }
    }
    return { key: pick.key, shared: pick.shared }
  }

  async analyze(input: AnalysisInput): Promise<AnalysisResult> {
    const base = {
      workspaceId: input.workspaceId,
      userId: input.userId,
      reportId: input.reportId,
      feature: "writeup" as const,
      promptVersion: WRITEUP_PROMPT.version,
    }
    const logs = input.logs ?? []
    if (!input.screenshots?.length && !logs.length && !input.note?.trim()) {
      return { analysis: null, error: "Nothing to analyse: no screenshots or logs." }
    }
    const gate = await this.gate("writeup", base)
    if ("error" in gate) return { analysis: null, error: gate.error }

    const images = await this.loadImages(input.screenshots ?? [], input.workspaceId)
    const run = await runWriteup({
      input: { note: input.note, logs, page: input.page, durationSeconds: input.durationSeconds },
      images,
      transport: this.transportFor(gate.key),
      budgetMs: input.budgetMs ?? 45_000,
    })
    const g = run.gen
    const flags = [
      ...run.evidence.flags.map((f) => `injection:${f}`),
      ...(run.evidence.secrets ? [`secrets_masked:${run.evidence.secrets}`] : []),
      ...(run.evidence.pii ? [`pii_masked:${run.evidence.pii}`] : []),
      ...(run.evidence.truncated ? ["input_truncated"] : []),
      ...(run.analysis && run.notes.length > (run.evidence.flags.length ? 1 : 0) ? ["grounding_fixed"] : []),
    ]
    await this.record({
      ...base,
      keySource: gate.shared ? "shared" : "own",
      outcome: g.outcome,
      reason: g.reason,
      model: g.model,
      attempts: g.attempts,
      latencyMs: g.latencyMs,
      inputTokens: g.inputTokens,
      outputTokens: g.outputTokens,
      flags,
    })
    if (!run.analysis) return { analysis: null, error: USER_MESSAGES[g.outcome] ?? BUSY, notes: run.notes }
    if (gate.shared) await this.settingsService.countSharedUse(input.workspaceId)
    return { analysis: run.analysis, model: g.model, promptVersion: WRITEUP_PROMPT.version, notes: run.notes }
  }

  /**
   * AI fix: the bug text is untrusted (cleaned and delimited), repo files are delimited as data.
   * Output is schema-checked: only files it was shown, never CI/deploy/secret files.
   */
  async generateFix(opts: {
    workspaceId: string
    userId?: string | null
    reportId: string
    bugText: string
    files: Record<string, string>
    feedback?: string
    budgetMs?: number
  }): Promise<{ answer: FixAnswer; model?: string } | { error: string }> {
    const base = { workspaceId: opts.workspaceId, userId: opts.userId, reportId: opts.reportId, feature: "fix" as const, promptVersion: FIX_PROMPT.version }
    const gate = await this.gate("fix", base)
    if ("error" in gate) return gate
    const bug = cleanUntrusted(opts.bugText.slice(0, 20_000))
    const text = [
      "## The bug",
      asData("bug_report", bug.text),
      "",
      "## Files from the repository",
      ...Object.entries(opts.files).map(([p, t]) => asData(`repo_file ${p.replace(/"/g, "")}`, t)),
      opts.feedback ?? "",
    ].join("\n")
    const gen = await generateStructured<FixAnswer>({
      transport: this.transportFor(gate.key),
      system: FIX_PROMPT.system,
      parts: [{ text }],
      validate: (raw) => validateFix(raw, Object.keys(opts.files)),
      budgetMs: opts.budgetMs ?? 100_000,
      maxOutputTokens: 8192,
      temperature: 0.1,
    })
    await this.record({
      ...base,
      keySource: gate.shared ? "shared" : "own",
      outcome: gen.outcome,
      reason: gen.reason,
      model: gen.model,
      attempts: gen.attempts,
      latencyMs: gen.latencyMs,
      inputTokens: gen.inputTokens,
      outputTokens: gen.outputTokens,
      flags: [
        ...bug.flags.map((f) => `injection:${f}`),
        ...(bug.secrets ? [`secrets_masked:${bug.secrets}`] : []),
        ...(bug.pii ? [`pii_masked:${bug.pii}`] : []),
      ],
    })
    if (!gen.value) return { error: USER_MESSAGES[gen.outcome] ?? BUSY }
    if (gate.shared) await this.settingsService.countSharedUse(opts.workspaceId)
    return { answer: gen.value, model: gen.model }
  }

  /** Never breaks the feature: a failed log write is only a warning. */
  async record(entry: CallLog) {
    const costUsd = entry.model ? estimateCostUsd(entry.model, entry.inputTokens ?? 0, entry.outputTokens ?? 0) : 0
    const row = { ...entry, reason: entry.reason?.slice(0, 200), flags: entry.flags ?? [], costUsd }
    this.logger.log(
      JSON.stringify({
        ai: row.feature,
        outcome: row.outcome,
        model: row.model,
        prompt: row.promptVersion,
        ms: row.latencyMs,
        tokens: [row.inputTokens ?? 0, row.outputTokens ?? 0],
        cost: costUsd,
        workspace: row.workspaceId,
        report: row.reportId,
        flags: row.flags,
      }),
    )
    await this.prisma.aiCall
      .create({
        data: {
          workspaceId: row.workspaceId,
          userId: row.userId ?? null,
          reportId: row.reportId,
          feature: row.feature,
          model: row.model,
          promptVersion: row.promptVersion,
          keySource: row.keySource,
          outcome: row.outcome,
          reason: row.reason,
          attempts: row.attempts ?? 0,
          latencyMs: Math.round(row.latencyMs ?? 0),
          inputTokens: row.inputTokens ?? 0,
          outputTokens: row.outputTokens ?? 0,
          costUsd,
          flags: row.flags,
        },
      })
      .catch((e) => this.logger.warn(`Could not save AI call log: ${e instanceof Error ? e.message : e}`))
  }

  /** Only reads our own uploaded screenshots (local disk or this workspace's Blob folder). */
  private async loadImages(urls: string[], workspaceId: string): Promise<Part[]> {
    const picked = urls.length > MAX_IMAGES ? [urls[0], ...urls.slice(-(MAX_IMAGES - 1))] : urls
    const parts: Part[] = []
    for (const url of picked) {
      try {
        let buffer: Buffer | null = null
        let mime = "image/jpeg"
        if (isBlobUrl(url) && isOwnUpload(url, "thumbnails", workspaceId)) {
          const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
          if (!res.ok) continue
          buffer = Buffer.from(await res.arrayBuffer())
          mime = res.headers.get("content-type")?.split(";")[0] || mimeFor(url)
        } else {
          const file = resolveUploadPath(url, this.uploadDir)
          if (!file) {
            this.logger.warn("Skipped a screenshot that is not an uploaded file")
            continue
          }
          buffer = await fs.readFile(file)
          mime = mimeFor(file)
        }
        if (!buffer || buffer.length > MAX_IMAGE_BYTES) continue
        parts.push({ inline_data: { mime_type: mime, data: buffer.toString("base64") } })
      } catch {
        // missing or unreadable
      }
    }
    return parts
  }
}

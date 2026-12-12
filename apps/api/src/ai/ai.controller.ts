import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query } from "@nestjs/common"
import { PrismaService } from "../prisma/prisma.service"
import { Auth, MinRole, type AuthContext } from "../auth/public.decorator"
import { RateLimit } from "../ops/rate-limit"
import { logActivity } from "../triage/activity"
import { AI_FEATURES, aiOffReason } from "./config"
import { FIX_PROMPT, WRITEUP_PROMPT } from "./prompts"
import { summarizeCalls, toEvalCase } from "./usage"

@Controller()
export class AiController {
  constructor(private readonly prisma: PrismaService) {}

  /** AI usage for this workspace: calls, cost, failures, fallback rate, guardrail hits. */
  @Get("ai/usage")
  async usage(@Auth() auth: AuthContext, @Query("days") daysArg?: string) {
    const days = Math.min(90, Math.max(1, Number.parseInt(daysArg ?? "30", 10) || 30))
    const since = new Date(Date.now() - days * 86_400_000)
    const rows = await this.prisma.aiCall.findMany({
      where: { workspaceId: auth.workspaceId, createdAt: { gte: since } },
      select: {
        feature: true,
        model: true,
        outcome: true,
        reason: true,
        latencyMs: true,
        inputTokens: true,
        outputTokens: true,
        costUsd: true,
        flags: true,
        promptVersion: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 5000,
    })
    return {
      days,
      ...summarizeCalls(rows),
      recent: rows.slice(0, 15),
      features: Object.fromEntries(AI_FEATURES.map((f) => [f, { on: !aiOffReason(f), message: aiOffReason(f) }])),
      prompts: { writeup: WRITEUP_PROMPT.version, fix: FIX_PROMPT.version },
    }
  }

  /** Thumbs up or down on the AI write-up. Saved in the report's activity and in the eval export. */
  @Post("reports/:id/ai-feedback")
  @HttpCode(200)
  @RateLimit({ name: "ai-feedback", by: "user", limit: 120, windowSec: 3600 })
  async feedback(@Auth() auth: AuthContext, @Param("id") id: string, @Body() body: { rating?: string }) {
    const rating = body?.rating
    if (rating !== "up" && rating !== "down") throw new BadRequestException('rating must be "up" or "down"')
    const report = await this.prisma.bugReport.findFirst({ where: { id, workspaceId: auth.workspaceId }, select: { id: true, aiStatus: true } })
    if (!report) throw new NotFoundException("Report not found")
    if (report.aiStatus !== "done") throw new BadRequestException("This report has no AI write-up")
    await logActivity(this.prisma, id, auth.userId, "ai_feedback", { rating, promptVersion: WRITEUP_PROMPT.version })
    return { ok: true, rating }
  }

  /**
   * Real reports as eval cases (JSON lines): cleaned evidence, the AI's original write-up, what people kept,
   * and thumbs. Save it next to evals/bug-writeup/cases.json to grow the golden set. Admins only.
   */
  @Get("ai/eval-export")
  @MinRole("admin")
  @RateLimit({ name: "ai-export", by: "user", limit: 10, windowSec: 3600 })
  async evalExport(@Auth() auth: AuthContext, @Query("limit") limitArg?: string) {
    const take = Math.min(200, Math.max(1, Number.parseInt(limitArg ?? "100", 10) || 100))
    const reports = await this.prisma.bugReport.findMany({
      where: { workspaceId: auth.workspaceId, aiStatus: "done" },
      select: {
        id: true,
        title: true,
        description: true,
        stepsToReproduce: true,
        severity: true,
        expectedResult: true,
        actualResult: true,
        aiRootCause: true,
        browserInfo: true,
        activity: { where: { kind: "ai_feedback" }, select: { data: true } },
      },
      orderBy: { createdAt: "desc" },
      take,
    })
    const cases = reports
      .map((r) => toEvalCase(r, r.activity.map((a) => String((a.data as { rating?: string } | null)?.rating ?? "")).filter(Boolean)))
      .filter((c): c is NonNullable<typeof c> => c !== null)
    return { count: cases.length, cases }
  }
}

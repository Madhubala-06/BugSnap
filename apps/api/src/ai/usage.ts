// Pure helpers for the AI usage view and the eval export. Tested in test/ai-usage.test.cjs.
import { cleanUntrusted } from "./guard"
import type { CapturedLog, PageContext } from "./context"

export interface CallRow {
  feature: string
  model: string | null
  outcome: string
  latencyMs: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  flags: string[]
}

/** Outcomes where the feature gave the user a result from the model. Everything else fell back. */
export const SUCCESS = new Set(["ok", "repaired"])
/** Refusals before any model call (kill switch, caps, no key, nothing to send). */
export const REFUSED = new Set(["off", "capped", "no_key", "no_input"])

export function summarizeCalls(rows: CallRow[]) {
  const count = (pred: (r: CallRow) => boolean) => rows.filter(pred).length
  const called = rows.filter((r) => !REFUSED.has(r.outcome))
  const ok = count((r) => SUCCESS.has(r.outcome))
  const group = (key: (r: CallRow) => string) => {
    const out: Record<string, { calls: number; ok: number; costUsd: number }> = {}
    for (const r of rows) {
      const k = key(r)
      out[k] ??= { calls: 0, ok: 0, costUsd: 0 }
      out[k].calls++
      if (SUCCESS.has(r.outcome)) out[k].ok++
      out[k].costUsd = round(out[k].costUsd + r.costUsd)
    }
    return out
  }
  return {
    calls: rows.length,
    ok,
    fallbacks: rows.length - ok,
    fallbackRate: rows.length ? round((rows.length - ok) / rows.length, 3) : 0,
    repaired: count((r) => r.outcome === "repaired"),
    refused: rows.length - called.length,
    inputTokens: rows.reduce((n, r) => n + r.inputTokens, 0),
    outputTokens: rows.reduce((n, r) => n + r.outputTokens, 0),
    costUsd: round(rows.reduce((n, r) => n + r.costUsd, 0)),
    avgLatencyMs: called.length ? Math.round(called.reduce((n, r) => n + r.latencyMs, 0) / called.length) : 0,
    injectionBlocked: count((r) => r.flags.some((f) => f.startsWith("injection:"))),
    secretsMasked: count((r) => r.flags.some((f) => f.startsWith("secrets_masked"))),
    groundingFixed: count((r) => r.flags.includes("grounding_fixed")),
    byFeature: group((r) => r.feature),
    byModel: group((r) => r.model ?? "none"),
    byOutcome: Object.fromEntries([...new Set(rows.map((r) => r.outcome))].map((o) => [o, count((r) => r.outcome === o)])),
  }
}

function round(n: number, digits = 6) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

/** What the AI wrote, saved with the report so later edits can be compared with it. */
export interface AiOriginal {
  title: string
  description: string
  steps: string[]
  severity: string
  expected?: string
  actual?: string
  rootCause?: string
  model?: string
  promptVersion: string
}

export interface ReportForExport {
  id: string
  title: string
  description: string | null
  stepsToReproduce: string[]
  severity: string
  expectedResult: string | null
  actualResult: string | null
  aiRootCause: string | null
  browserInfo: unknown
}

/**
 * One eval case from a real report: the (cleaned) captured evidence, what the AI wrote, what people kept.
 * "accepted" = nobody changed the AI fields; "edited" lists the fields people changed.
 * The input is cleaned the same way as for the model, so the export carries no secrets or emails.
 */
export function toEvalCase(r: ReportForExport, ratings: string[]) {
  const info = (r.browserInfo ?? {}) as { logs?: CapturedLog[]; page?: PageContext; userNote?: string; aiOriginal?: AiOriginal }
  const ai = info.aiOriginal
  if (!ai) return null
  const strip = (s?: string | null) =>
    (s ?? "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim()
  const changed: string[] = []
  if (strip(r.title) !== strip(ai.title)) changed.push("title")
  if (strip(r.description) !== strip(ai.description)) changed.push("description")
  if (JSON.stringify(r.stepsToReproduce ?? []) !== JSON.stringify(ai.steps ?? [])) changed.push("steps")
  if (r.severity.toLowerCase() !== ai.severity.toLowerCase()) changed.push("severity")
  if (strip(r.expectedResult) !== strip(ai.expected)) changed.push("expected")
  if (strip(r.actualResult) !== strip(ai.actual)) changed.push("actual")
  const clean = (s?: string) => (s ? cleanUntrusted(s).text : s)
  const page = info.page ? { url: clean(info.page.url), title: clean(info.page.title) } : undefined
  return {
    id: `report-${r.id}`,
    source: "production-export",
    promptVersion: ai.promptVersion,
    model: ai.model,
    verdict: changed.length ? "edited" : "accepted",
    changed,
    ratings,
    input: {
      note: clean(info.userNote),
      page,
      logs: (info.logs ?? []).slice(0, 200).map((l) => ({ type: l.type, level: l.level, message: clean(l.message) ?? "", timestamp: l.timestamp })),
    },
    ai,
    human: {
      title: r.title,
      description: strip(r.description),
      steps: r.stepsToReproduce,
      severity: r.severity.toLowerCase(),
      expected: r.expectedResult ?? undefined,
      actual: r.actualResult ?? undefined,
    },
  }
}

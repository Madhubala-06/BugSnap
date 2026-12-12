// One place for AI models, limits, prices, timeouts and kill switches. Every value can be overridden by env.
// Read on every call (not at import) so tests and evals can change env.

export type AiFeature = "writeup" | "fix"
export const AI_FEATURES: AiFeature[] = ["writeup", "fix"]

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

/** Estimated USD per 1M tokens (input, output). Used only for the usage view, not billing. */
const DEFAULT_PRICES: Record<string, [number, number]> = {
  flash: [0.3, 2.5],
  "flash-lite": [0.1, 0.4],
  pro: [1.25, 10],
}

export function aiConfig() {
  return {
    models: list(process.env.GEMINI_MODELS || "gemini-3.8-flash,gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3.1-flash-lite,gemini-flash-latest"),
    /** Per model call. Background jobs on Vercel can wait longer than a request. */
    callTimeoutMs: num("AI_CALL_TIMEOUT_MS", 25_000),
    /** Retries on the same model for retryable errors (429, 5xx, timeouts). */
    maxRetriesPerModel: num("AI_MAX_RETRIES", 2),
    /** A model that failed with a retryable error is skipped for this long (per server instance). */
    cooldownMs: num("AI_MODEL_COOLDOWN_MS", 60_000),
    backoffBaseMs: num("AI_BACKOFF_BASE_MS", 800),
    backoffMaxMs: num("AI_BACKOFF_MAX_MS", 8_000),
    /** Prompt text sent to the model (evidence), in characters. */
    maxInputChars: num("AI_MAX_INPUT_CHARS", 60_000),
    maxOutputTokens: num("AI_MAX_OUTPUT_TOKENS", 4096),
    /** Every AI call (own key or shared) counts here. Stops runaway cost and abuse. */
    dailyCallsPerWorkspace: num("AI_DAILY_CALLS_PER_WORKSPACE", 200),
    hourlyCallsPerUser: num("AI_HOURLY_CALLS_PER_USER", 30),
  }
}

/** Global "AI off" (AI_DISABLED=true) or one feature off (AI_DISABLED_FEATURES=writeup,fix). */
export function aiOffReason(feature: AiFeature): string | null {
  if (/^(1|true|yes|on)$/i.test(process.env.AI_DISABLED ?? "")) return "AI is turned off for now. Your report is saved and you can edit it by hand."
  if (list(process.env.AI_DISABLED_FEATURES).includes(feature)) {
    return feature === "fix"
      ? "AI fixes are turned off for now. Use Copy fix prompt to fix it with your own coding agent."
      : "AI write-ups are turned off for now. Your report is saved and you can edit it by hand."
  }
  return null
}

export function priceFor(model: string): [number, number] {
  const m = model.toLowerCase()
  const env = process.env.AI_PRICES_USD_PER_MTOK // e.g. "gemini-3.5-flash=0.3/2.5,gemini-3.1-flash-lite=0.1/0.4"
  for (const pair of list(env)) {
    const [name, prices] = pair.split("=")
    const [i, o] = (prices ?? "").split("/").map(Number)
    if (name?.trim().toLowerCase() === m && Number.isFinite(i) && Number.isFinite(o)) return [i, o]
  }
  if (m.includes("lite")) return DEFAULT_PRICES["flash-lite"]
  if (m.includes("pro")) return DEFAULT_PRICES.pro
  return DEFAULT_PRICES.flash
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const [i, o] = priceFor(model)
  return Math.round(((inputTokens * i + outputTokens * o) / 1_000_000) * 1e6) / 1e6
}

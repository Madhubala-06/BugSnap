// The model call loop: timeouts, retries only on retryable errors (with backoff and jitter), a model fallback
// chain with cool-down, schema validation with one repair attempt, and a result that says exactly what happened.
// The transport is injected, so tests and evals run with a fake model and no network.
import { aiConfig } from "./config"
import { parseJsonObject, type Validated } from "./schema"
import { repairMessage } from "./prompts"

export type Part = { text: string } | { inline_data: { mime_type: string; data: string } }

export interface ModelRequest {
  model: string
  system: string
  /** Conversation: user parts, then (for a repair) the model's reply and a follow-up. */
  turns: { role: "user" | "model"; parts: Part[] }[]
  maxOutputTokens: number
  temperature: number
  timeoutMs: number
}

export type ModelReply =
  | { ok: true; text: string; inputTokens: number; outputTokens: number }
  | { ok: false; status: number; message: string; inputTokens?: number; outputTokens?: number }

export type ModelTransport = (req: ModelRequest) => Promise<ModelReply>

export type Outcome = "ok" | "repaired" | "invalid_output" | "busy" | "timeout" | "key_rejected" | "error" | "no_models"

export interface GenerateResult<T> {
  value: T | null
  outcome: Outcome
  model?: string
  /** Every model request made (including retries and the repair). */
  attempts: number
  inputTokens: number
  outputTokens: number
  latencyMs: number
  /** Short reason for the log and the user (no raw model text). */
  reason?: string
}

/** 429, 5xx, timeouts and network errors are worth retrying. 4xx (bad request, bad key) are not. */
export function isRetryable(status: number) {
  return status === 0 || status === 408 || status === 429 || status >= 500
}

/** Exponential backoff with full jitter: random in [0, min(max, base * 2^attempt)]. */
export function backoffMs(attempt: number, base: number, max: number, random = Math.random) {
  return Math.round(random() * Math.min(max, base * 2 ** attempt))
}

/** Models that just failed with a retryable error are skipped until their cool-down ends. Per server instance. */
const cooldowns = new Map<string, number>()
export function coolDown(model: string, ms: number, now = Date.now()) {
  cooldowns.set(model, now + ms)
}
export function isCooling(model: string, now = Date.now()) {
  const until = cooldowns.get(model)
  if (!until) return false
  if (until <= now) {
    cooldowns.delete(model)
    return false
  }
  return true
}
export function resetCooldowns() {
  cooldowns.clear()
}

/** Puts cooling models last instead of dropping them, so a request still has something to try. */
export function modelOrder(models: string[], now = Date.now()) {
  const fresh = models.filter((m) => !isCooling(m, now))
  return [...fresh, ...models.filter((m) => isCooling(m, now))]
}

export interface GenerateOptions<T> {
  transport: ModelTransport
  system: string
  parts: Part[]
  validate: (raw: Record<string, unknown>) => Validated<T>
  models?: string[]
  /** Stop starting new requests after this many ms. */
  budgetMs: number
  maxOutputTokens?: number
  temperature?: number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
  now?: () => number
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function generateStructured<T>(opts: GenerateOptions<T>): Promise<GenerateResult<T>> {
  const cfg = aiConfig()
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? realSleep
  const started = now()
  const deadline = started + opts.budgetMs
  const models = modelOrder(opts.models ?? cfg.models, started)
  const result: GenerateResult<T> = { value: null, outcome: "no_models", attempts: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0 }
  const finish = (r: Partial<GenerateResult<T>>) => Object.assign(result, r, { latencyMs: now() - started })

  const call = async (model: string, turns: ModelRequest["turns"]): Promise<ModelReply> => {
    const left = deadline - now()
    result.attempts++
    const reply = await opts.transport({
      model,
      system: opts.system,
      turns,
      maxOutputTokens: opts.maxOutputTokens ?? cfg.maxOutputTokens,
      temperature: opts.temperature ?? 0.2,
      timeoutMs: Math.max(1_000, Math.min(cfg.callTimeoutMs, left)),
    })
    result.inputTokens += reply.inputTokens ?? 0
    result.outputTokens += reply.outputTokens ?? 0
    return reply
  }

  const user = { role: "user" as const, parts: opts.parts }
  for (const model of models) {
    for (let retry = 0; retry <= cfg.maxRetriesPerModel; retry++) {
      if (now() >= deadline - 1_000) return finish({ outcome: result.outcome === "no_models" ? "timeout" : result.outcome, reason: "Ran out of time." })
      const reply = await call(model, [user])
      if (!reply.ok) {
        if ((reply.status === 400 || reply.status === 401 || reply.status === 403) && /api key|permission|unauthori/i.test(reply.message)) {
          return finish({ outcome: "key_rejected", model, reason: "The AI provider rejected the API key." })
        }
        if (reply.status === 404) {
          finish({ outcome: "error", model, reason: `Model ${model} is not available.` })
          break
        }
        if (!isRetryable(reply.status)) {
          finish({ outcome: "error", model, reason: `AI request failed (${reply.status}).` })
          break
        }
        finish({ outcome: reply.status === 0 && /timeout|abort/i.test(reply.message) ? "timeout" : "busy", model, reason: "The AI is busy." })
        // Quota errors will not pass within seconds: move to the next model at once.
        if (/quota|billing|exhausted/i.test(reply.message) || retry === cfg.maxRetriesPerModel) {
          coolDown(model, cfg.cooldownMs, now())
          break
        }
        await sleep(backoffMs(retry, cfg.backoffBaseMs, cfg.backoffMaxMs, opts.random))
        continue
      }

      // Got an answer: parse and validate. One repair request on the same model, then give up safely.
      const first = check(reply.text, opts.validate)
      if (first.ok) return finish({ value: first.value, outcome: "ok", model, reason: undefined })
      if (now() >= deadline - 1_000) return finish({ outcome: "invalid_output", model, reason: "The AI answer was not in the expected format." })
      const fixed = await call(model, [
        user,
        { role: "model", parts: [{ text: reply.text.slice(0, 8_000) }] },
        { role: "user", parts: [{ text: repairMessage(first.errors) }] },
      ])
      const second = fixed.ok ? check(fixed.text, opts.validate) : null
      if (second?.ok) return finish({ value: second.value, outcome: "repaired", model, reason: undefined })
      return finish({ outcome: "invalid_output", model, reason: "The AI answer was not in the expected format." })
    }
  }
  return finish({})
}

function check<T>(text: string, validate: (raw: Record<string, unknown>) => Validated<T>): Validated<T> {
  const parsed = parseJsonObject(text)
  return parsed.ok ? validate(parsed.value) : parsed
}

/** Google Gemini over HTTPS. The key goes in a header, never in the URL. */
export function geminiTransport(apiKey: string): ModelTransport {
  return async (req) => {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: req.turns,
          generationConfig: { temperature: req.temperature, maxOutputTokens: req.maxOutputTokens, responseMimeType: "application/json" },
        }),
        signal: AbortSignal.timeout(req.timeoutMs),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => "")
        // Only the provider's short status text: never our prompt or the key.
        return { ok: false, status: response.status, message: text.slice(0, 200) }
      }
      const data = (await response.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[]
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
      }
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? ""
      const usage = { inputTokens: data.usageMetadata?.promptTokenCount ?? 0, outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0 }
      if (!text) return { ok: false, status: 502, message: "empty answer", ...usage }
      return { ok: true, text, ...usage }
    } catch (error) {
      return { ok: false, status: 0, message: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : "network error" }
    }
  }
}

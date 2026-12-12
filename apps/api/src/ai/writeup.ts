// The AI write-up pipeline, without Nest or a database, so the service, the tests and the evals all run the same code:
// clean the evidence -> one model call (schema-checked, one repair) -> redact and ground the answer.
import { aiConfig } from "./config"
import { buildLogDigest, buildPageBlock, fallbackSummary, summarizeLogs, type CapturedLog, type PageContext } from "./context"
import { asData, cleanUntrusted, redact } from "./guard"
import { groundWriteup } from "./grounding"
import { generateStructured, type GenerateResult, type ModelTransport, type Part } from "./llm"
import { WRITEUP_PROMPT } from "./prompts"
import { validateWriteup, type BugAnalysis } from "./schema"

export interface WriteupInput {
  note?: string
  logs: CapturedLog[]
  page?: PageContext
  durationSeconds?: number
  imageCount?: number
}

export interface Evidence {
  text: string
  /** Names of injection patterns that were removed. */
  flags: string[]
  secrets: number
  pii: number
  truncated: boolean
}

/** Builds the user message. Untrusted text is cleaned and wrapped in <data> tags; the total size is capped. */
export function buildWriteupEvidence(input: WriteupInput, maxChars = aiConfig().maxInputChars): Evidence {
  const flags = new Set<string>()
  let secrets = 0
  let pii = 0
  const clean = (text: string) => {
    const c = cleanUntrusted(text)
    c.flags.forEach((f) => flags.add(f))
    secrets += c.secrets
    pii += c.pii
    return c.text
  }
  const counts = summarizeLogs(input.logs)
  const note = input.note?.trim() ? clean(input.note.slice(0, 1500)) : ""
  const page = clean(buildPageBlock(input.page))
  // Leave room for the rest; the digest is the biggest part and is trimmed first.
  let digest = clean(buildLogDigest(input.logs))
  const budget = Math.max(2_000, maxChars - note.length - page.length - 1_000)
  const truncated = digest.length > budget
  if (truncated) digest = `${digest.slice(0, budget)}\n[timeline cut to fit the size limit]`

  const text = [
    ...(note ? ["## What the person reporting it wrote", asData("reporter_note", note), ""] : []),
    "## Page",
    asData("page", page),
    input.durationSeconds ? `Recording length: ${input.durationSeconds}s` : "",
    "",
    `## Timeline (${counts.total} events: ${counts.errors} errors, ${counts.warnings} warnings, ${counts.failedRequests} failed requests, ${counts.clicks} clicks)`,
    asData("timeline", digest),
    "",
    `## Screenshots: ${input.imageCount ?? 0} attached in time order (first one is the start, last is the end).`,
  ].join("\n")
  return { text, flags: [...flags], secrets, pii, truncated }
}

export interface WriteupRun {
  analysis: BugAnalysis | null
  gen: GenerateResult<BugAnalysis>
  evidence: Evidence
  /** Plain notes shown with the write-up (grounding fixes, removed instructions). */
  notes: string[]
  /** The exact user text sent to the model (for evals; never logged). */
  promptText: string
}

export async function runWriteup(opts: {
  input: WriteupInput
  images?: Part[]
  transport: ModelTransport
  budgetMs: number
  models?: string[]
  sleep?: (ms: number) => Promise<void>
}): Promise<WriteupRun> {
  const images = opts.images ?? []
  const evidence = buildWriteupEvidence({ ...opts.input, imageCount: images.length })
  const gen = await generateStructured<BugAnalysis>({
    transport: opts.transport,
    system: WRITEUP_PROMPT.system,
    parts: [{ text: evidence.text }, ...images],
    validate: validateWriteup,
    models: opts.models,
    budgetMs: opts.budgetMs,
    sleep: opts.sleep,
  })
  const notes: string[] = []
  if (evidence.flags.length) notes.push("Some captured text looked like instructions to an AI. It was not sent to the AI.")
  if (!gen.value) return { analysis: null, gen, evidence, notes, promptText: evidence.text }

  // The model may echo secrets it saw in a screenshot: redact the answer too.
  const scrub = (s?: string) => (s === undefined ? s : redact(s).text)
  const v = gen.value
  const scrubbed: BugAnalysis = {
    ...v,
    title: scrub(v.title) ?? v.title,
    description: scrub(v.description) ?? "",
    expected: scrub(v.expected),
    actual: scrub(v.actual),
    rootCause: scrub(v.rootCause),
    affectedArea: scrub(v.affectedArea),
    steps: v.steps.map((s) => redact(s).text),
    suggestions: v.suggestions.map((s) => redact(s).text),
  }
  const fallback = fallbackSummary(opts.input.logs, opts.input.page).steps.map((s) => redact(s).text)
  const grounded = groundWriteup(scrubbed, evidence.text, fallback)
  notes.push(...grounded.issues)
  return { analysis: grounded.analysis, gen, evidence, notes, promptText: evidence.text }
}

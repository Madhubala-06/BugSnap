// Schema checks for model output. Small on purpose (no extra dependency): each validator returns either a clean,
// normalised value or a list of errors that is sent back to the model once as a repair request.
import { plainText } from "./guard"

export type Validated<T> = { ok: true; value: T } | { ok: false; errors: string[] }

export const SEVERITIES = ["low", "medium", "high", "critical"] as const
export const CONFIDENCES = ["high", "medium", "low"] as const

export interface BugAnalysis {
  title: string
  description: string
  severity: (typeof SEVERITIES)[number]
  steps: string[]
  expected?: string
  actual?: string
  suggestions: string[]
  rootCause?: string
  affectedArea?: string
  confidence?: (typeof CONFIDENCES)[number]
}

/** Model text to JSON. Accepts ```json fences and leading/trailing chatter around one object. */
export function parseJsonObject(text: string): Validated<Record<string, unknown>> {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim()
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s)
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  const direct = tryParse(cleaned)
  if (direct) return { ok: true, value: direct }
  const start = cleaned.indexOf("{")
  const end = cleaned.lastIndexOf("}")
  const inner = start >= 0 && end > start ? tryParse(cleaned.slice(start, end + 1)) : null
  if (inner) return { ok: true, value: inner }
  return { ok: false, errors: ["the reply was not a JSON object"] }
}

const isStr = (v: unknown): v is string => typeof v === "string"
const optText = (v: unknown, max: number) => (isStr(v) && v.trim() ? plainText(v, max) || undefined : undefined)

export function validateWriteup(raw: Record<string, unknown>): Validated<BugAnalysis> {
  const errors: string[] = []
  if (!isStr(raw.title) || !raw.title.trim()) errors.push(`"title" must be a non-empty string`)
  if (!isStr(raw.description)) errors.push(`"description" must be a string`)
  const severity = isStr(raw.severity) ? raw.severity.trim().toLowerCase() : ""
  if (!(SEVERITIES as readonly string[]).includes(severity)) errors.push(`"severity" must be one of ${SEVERITIES.join(", ")}`)
  if (!Array.isArray(raw.steps) || raw.steps.some((s) => !isStr(s))) errors.push(`"steps" must be an array of strings`)
  if (raw.suggestions !== undefined && (!Array.isArray(raw.suggestions) || raw.suggestions.some((s) => !isStr(s))))
    errors.push(`"suggestions" must be an array of strings`)
  for (const k of ["expected", "actual", "rootCause", "affectedArea"]) {
    if (raw[k] !== undefined && raw[k] !== null && !isStr(raw[k])) errors.push(`"${k}" must be a string`)
  }
  const confidence = isStr(raw.confidence) ? raw.confidence.trim().toLowerCase() : undefined
  if (confidence !== undefined && !(CONFIDENCES as readonly string[]).includes(confidence)) errors.push(`"confidence" must be high, medium or low`)
  if (errors.length) return { ok: false, errors }

  const items = (v: unknown, max: number) =>
    (Array.isArray(v) ? v : [])
      .map((s) => plainText(String(s), 400))
      .filter(Boolean)
      .slice(0, max)
  const title = plainText(String(raw.title), 120)
  if (!title) return { ok: false, errors: [`"title" is empty after removing markup`] }
  return {
    ok: true,
    value: {
      title,
      description: plainText(String(raw.description), 4000),
      severity: severity as BugAnalysis["severity"],
      steps: items(raw.steps, 15),
      expected: optText(raw.expected, 1000),
      actual: optText(raw.actual, 1000),
      suggestions: items(raw.suggestions, 8),
      rootCause: optText(raw.rootCause, 1500),
      affectedArea: optText(raw.affectedArea, 200),
      confidence: confidence as BugAnalysis["confidence"],
    },
  }
}

export interface FixEdit {
  path: string
  find: string
  replace: string
}
export interface FixAnswer {
  summary: string
  rootCause?: string
  confidence?: (typeof CONFIDENCES)[number]
  edits: FixEdit[]
}

/** Files the AI may never change, even if it was shown them. */
const FORBIDDEN_PATHS =
  /(^|\/)(\.github\/|\.env|\.npmrc|\.gitlab-ci|Dockerfile$|vercel\.json$|netlify\.toml$|package(-lock)?\.json$|pnpm-lock\.yaml$|yarn\.lock$)/i

export function validateFix(raw: Record<string, unknown>, shownPaths: string[]): Validated<FixAnswer> {
  const errors: string[] = []
  if (!isStr(raw.summary) || !raw.summary.trim()) errors.push(`"summary" must be a non-empty string`)
  if (!Array.isArray(raw.edits)) errors.push(`"edits" must be an array`)
  const confidence = isStr(raw.confidence) ? raw.confidence.trim().toLowerCase() : undefined
  if (confidence !== undefined && !(CONFIDENCES as readonly string[]).includes(confidence)) errors.push(`"confidence" must be high, medium or low`)
  const edits: FixEdit[] = []
  for (const [i, e] of (Array.isArray(raw.edits) ? raw.edits : []).slice(0, 20).entries()) {
    const edit = e as Record<string, unknown>
    if (!edit || !isStr(edit.path) || !isStr(edit.find) || !isStr(edit.replace) || !edit.find) {
      errors.push(`edit ${i + 1} needs "path", "find" and "replace" strings`)
      continue
    }
    if (FORBIDDEN_PATHS.test(edit.path)) errors.push(`edit ${i + 1} changes ${edit.path}, which is not allowed`)
    else if (!shownPaths.includes(edit.path)) errors.push(`edit ${i + 1} changes ${edit.path}, which you were not shown`)
    edits.push({ path: edit.path, find: edit.find, replace: edit.replace })
  }
  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    value: {
      summary: plainText(String(raw.summary), 600),
      rootCause: optText(raw.rootCause, 600),
      confidence: confidence as FixAnswer["confidence"],
      edits,
    },
  }
}

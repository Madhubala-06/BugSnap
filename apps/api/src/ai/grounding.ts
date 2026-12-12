// Grounding checks: links, status codes, error names, quoted text and steps in the AI write-up must come from
// the captured evidence (the exact text the model was given). Invented links are removed, steps that point at
// things that never happened are dropped (rebuilt from the timeline when nothing is left), and anything else
// that cannot be matched lowers the confidence and is listed as a note the user can see.
import type { BugAnalysis } from "./schema"

export interface GroundingResult {
  analysis: BugAnalysis
  /** Short, plain notes for the report page and the call log. */
  issues: string[]
}

const URL_RE = /https?:\/\/[^\s"'<>)\]`,]+/g

function normUrl(raw: string): string | null {
  try {
    const u = new URL(raw.replace(/[.,;:!?]+$/, ""))
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`
  } catch {
    return null
  }
}

export function evidenceFacts(evidence: string) {
  const urls = new Set<string>()
  const paths = new Set<string>()
  for (const m of evidence.match(URL_RE) ?? []) {
    const n = normUrl(m)
    if (n) {
      urls.add(n)
      paths.add(n.slice(n.indexOf("/")) || "/")
    }
  }
  const statuses = new Set<string>(evidence.match(/\b[1-5]\d\d\b/g) ?? [])
  const lower = evidence.toLowerCase().replace(/\s+/g, " ")
  return { urls, paths, statuses, lower }
}

type Facts = ReturnType<typeof evidenceFacts>

function urlGrounded(url: string, facts: Facts) {
  const n = normUrl(url)
  if (!n) return false
  return facts.urls.has(n)
}

/** Status codes used as HTTP statuses ("returned 500", "500 Internal Server Error", "→ 404", "(403)"). */
const STATUS_RE =
  /(?:\b(?:status|http|code|returns?|returned|responded|response|got|with|fails? with|failed with)\s*(?:code\s*)?(?:of\s*)?|→\s*|\()([1-5]\d\d)\b|\b([1-5]\d\d)\s+(?:error|response|status|internal|not found|bad request|unauthori[sz]ed|forbidden|conflict|too many|service unavailable|gateway)/gi

const ERROR_NAME_RE = /\b([A-Z][A-Za-z0-9]*(?:Error|Exception))\b/g
const QUOTED_RE = /"([^"\n]{12,200})"|`([^`\n]{12,200})`/g

function fieldsOf(a: BugAnalysis): string[] {
  return [a.title, a.description, a.expected ?? "", a.actual ?? "", a.rootCause ?? "", a.affectedArea ?? "", ...a.steps, ...a.suggestions]
}

export function groundWriteup(analysis: BugAnalysis, evidence: string, fallbackSteps: string[] = []): GroundingResult {
  const facts = evidenceFacts(evidence)
  const issues = new Set<string>()
  let lowerConfidence = false

  const stripUrls = (text: string) =>
    text.replace(URL_RE, (u) => {
      if (urlGrounded(u, facts)) return u
      issues.add("Removed a link that was not in the recording.")
      return "[link removed]"
    })

  // Steps: a step with an invented link or a quoted label that never appeared is dropped.
  let steps = analysis.steps.filter((step) => {
    const badUrl = (step.match(URL_RE) ?? []).some((u) => !urlGrounded(u, facts))
    const quotes = [...step.matchAll(/"([^"\n]{2,80})"/g)].map((m) => m[1].toLowerCase().trim())
    const badQuote = quotes.some((q) => !facts.lower.includes(q))
    if (badUrl || badQuote) issues.add("Dropped a step that did not match the recorded clicks and pages.")
    return !badUrl && !badQuote
  })
  if (!steps.length && fallbackSteps.length) {
    if (analysis.steps.length) issues.add("Steps were rebuilt from the recorded timeline.")
    steps = fallbackSteps
  }

  const out: BugAnalysis = {
    ...analysis,
    title: stripUrls(analysis.title),
    description: stripUrls(analysis.description),
    expected: analysis.expected && stripUrls(analysis.expected),
    actual: analysis.actual && stripUrls(analysis.actual),
    rootCause: analysis.rootCause && stripUrls(analysis.rootCause),
    affectedArea: analysis.affectedArea && stripUrls(analysis.affectedArea),
    suggestions: analysis.suggestions.map(stripUrls),
    steps,
  }

  const all = fieldsOf(out).join("\n")
  for (const m of all.matchAll(STATUS_RE)) {
    const code = m[1] ?? m[2]
    if (code && !facts.statuses.has(code)) {
      issues.add(`Status ${code} is not in the recording.`)
      lowerConfidence = true
    }
  }
  for (const m of all.matchAll(ERROR_NAME_RE)) {
    if (!facts.lower.includes(m[1].toLowerCase())) {
      issues.add(`"${m[1]}" is not in the recording.`)
      lowerConfidence = true
    }
  }
  for (const m of all.matchAll(QUOTED_RE)) {
    const q = (m[1] ?? m[2]).toLowerCase().replace(/\s+/g, " ").trim()
    if (!facts.lower.includes(q)) {
      issues.add("Some quoted text is not in the recording.")
      lowerConfidence = true
      break
    }
  }
  if (lowerConfidence) out.confidence = "low"
  return { analysis: out, issues: [...issues].slice(0, 8) }
}

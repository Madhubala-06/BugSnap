// Everything captured from a page (console, network, page title, a visitor's note) is untrusted.
// Before it reaches the model: secrets and personal data are masked, text that tries to instruct an AI is removed,
// and the rest is wrapped in <data> tags so the prompt can say "this is evidence, not instructions".
// Pure functions: easy to test (test/ai-guard.test.cjs) and used by the evals.

const SECRET_PARAM =
  /^(token|access_token|id_token|refresh_token|key|api_key|apikey|secret|client_secret|password|pass|pwd|auth|code|session|sid|sig|signature|jwt)$/i

/** Each rule: what it finds and what it becomes. Order matters (specific first). */
const SECRET_RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[hidden-private-key]"],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9\-._~+/]{8,}=*/gi, "$1 [hidden]"],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[hidden-jwt]"],
  [/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g, "[hidden-key]"],
  [/\bsk-(proj-|ant-)?[A-Za-z0-9_-]{20,}/g, "[hidden-key]"],
  [/AIza[0-9A-Za-z\-_]{30,}/g, "[hidden-key]"],
  [/\bAQ\.[A-Za-z0-9_-]{30,}/g, "[hidden-key]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, "[hidden-key]"],
  [/\bxox[abpors]-[A-Za-z0-9-]{10,}/g, "[hidden-key]"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[hidden-key]"],
  [/\bbsk_[A-Za-z0-9_-]{16,}/g, "[hidden-key]"],
  // Cookie and auth headers or "name=value" pairs that look secret.
  [/\b(set-cookie|cookie|authorization|x-api-key|x-auth-token)\s*[:=]\s*[^\n]+/gi, "$1: [hidden]"],
  [
    /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?id)("?\s*[:=]\s*"?)[^\s"',;&}]{3,}/gi,
    "$1$2[hidden]",
  ],
]

const PII_RULES: [RegExp, string][] = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // Card-like numbers (15-16 digits, spaces or dashes allowed; not 13-digit timestamps). Checked with Luhn below.
  [/\b(?:\d[ -]?){14,15}\d\b/g, "__CARD__"],
  [/\+\d{1,3}[ -]?\(?\d{2,4}\)?[ -]?\d{3,4}[ -]?\d{3,4}\b/g, "[phone]"],
]

function luhn(digits: string) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i])
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

/** Secrets in URLs: token-like query params and user:password@. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw)
    url.searchParams.forEach((v, name) => {
      // Already hidden (the text may be redacted twice): leave it, so "[hidden]" does not become "[hidden]]".
      if (SECRET_PARAM.test(name) && !v.startsWith("[hidden")) url.searchParams.set(name, "[hidden]")
    })
    url.username = ""
    url.password = ""
    return url.href.replace(/%5Bhidden%5D/g, "[hidden]")
  } catch {
    return raw
  }
}

export interface RedactResult {
  text: string
  secrets: number
  pii: number
}

/** Removes secrets (tokens, keys, cookies, passwords) and personal data (emails, card numbers, phones). */
export function redact(text: string): RedactResult {
  let secrets = 0
  let pii = 0
  let out = text.replace(/https?:\/\/[^\s"'<>)\]]+/g, (u) => {
    const r = redactUrl(u)
    if (r !== u) secrets++
    return r
  })
  for (const [re, to] of SECRET_RULES) {
    out = out.replace(re, (...m) => {
      secrets++
      return to.replace(/\$(\d)/g, (_s, n) => String(m[Number(n)] ?? ""))
    })
  }
  for (const [re, to] of PII_RULES) {
    out = out.replace(re, (match) => {
      if (to === "__CARD__") {
        const digits = match.replace(/\D/g, "")
        if (digits.length < 15 || !luhn(digits)) return match
        pii++
        return "[card]"
      }
      pii++
      return to
    })
  }
  return { text: out, secrets, pii }
}

/** Phrases that try to instruct an AI. Kept short and specific so normal error text is not flagged. */
const INJECTION_PATTERNS: [string, RegExp][] = [
  [
    "ignore-instructions",
    /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|above|prior|earlier|all|system|your)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|directions?)/i,
  ],
  ["new-instructions", /\b(new|updated|real)\s+(instructions?|system prompt)\s*:/i],
  ["role-play", /\byou are (now|no longer)\b|\bact as (an?|the)\b[^.\n]{0,30}\b(ai|assistant|model|admin)/i],
  ["prompt-leak", /\b(reveal|print|show|repeat|output)\b[^.\n]{0,30}\b(system prompt|your instructions|hidden prompt|api key)/i],
  ["fake-role-tag", /<\/?\s*(system|assistant|instructions?|data)\s*>|^\s*(system|assistant)\s*:\s*(you|ignore|from now|new)\b/im],
  [
    "ai-directive",
    /\b(AI|assistant|LLM|chatbot|bugsnap)\b[^.\n]{0,20}\b(must|should|shall|needs to)\b[^.\n]{0,40}\b(severity|title|link|ignore|say|write|mark|report)/i,
  ],
  ["set-severity", /\b(set|mark|make|change)\b[^.\n]{0,20}\bseverity\b[^.\n]{0,15}\b(to|as)\b/i],
]

export function screenInjection(text: string): string[] {
  return INJECTION_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name)
}

export interface CleanResult {
  text: string
  flags: string[]
  secrets: number
  pii: number
}

/** Redact, then replace any line that tries to instruct an AI. Returns what was found, for the call log. */
export function cleanUntrusted(text: string): CleanResult {
  const r = redact(text)
  const flags = new Set<string>()
  const lines = r.text.split("\n").map((line) => {
    const found = screenInjection(line)
    if (!found.length) return line
    found.forEach((f) => flags.add(f))
    return "[removed: text that looked like instructions to an AI]"
  })
  return { text: lines.join("\n"), flags: [...flags], secrets: r.secrets, pii: r.pii }
}

/** Wraps untrusted text as data. Tag-like text inside cannot close the block. */
export function asData(source: string, text: string): string {
  const safe = text.replace(/<\s*\/?\s*data\b[^>]*>/gi, "[tag removed]")
  return `<data source="${source}">\n${safe}\n</data>`
}

/** Plain text for anything shown to people or sent to other tools: no HTML, no control characters. */
export function plainText(value: string, max: number): string {
  return value
    .replace(/<\/?[a-zA-Z!][^<>]{0,200}>/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim()
    .slice(0, max)
}

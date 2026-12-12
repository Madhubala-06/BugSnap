#!/usr/bin/env node
// Offline evals for BugSnap's AI features. Runs the production pipeline (dist/) on the golden datasets.
//
//   npm run eval                 fake model (recorded replies), no network. Used in CI as a regression gate.
//   npm run eval -- --real       real Gemini when GEMINI_API_KEY is set (skips cleanly without one).
//   options: --only=<dataset>  --min=<pass rate 0..1, default 0.95>  --no-save
//
// Writes evals/results/<dataset>-<mode>-<timestamp>.json and prints the change against the previous run of the same mode.
const fs = require("node:fs")
const path = require("node:path")
const { runWriteup } = require("../dist/ai/writeup")
const { generateStructured, geminiTransport, resetCooldowns } = require("../dist/ai/llm")
const { validateWriteup, validateFix } = require("../dist/ai/schema")
const { buildFixPrompt } = require("../dist/ai/fix")
const { applyEdits } = require("../dist/ai-fix/pick-files")
const { WRITEUP_PROMPT, FIX_PROMPT } = require("../dist/ai/prompts")

const args = process.argv.slice(2)
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
const value = (name, fallback) => flag(name)?.split("=")[1] ?? fallback
const REAL = Boolean(flag("real"))
const MODE = REAL ? "real" : "fake"
const MIN = Number(value("min", "0.95"))
const ONLY = value("only", "")
const RESULTS = path.join(__dirname, "results")

if (REAL && !process.env.GEMINI_API_KEY) {
  console.log("Skipping the real-model eval: GEMINI_API_KEY is not set. Run without --real for the offline eval.")
  process.exit(0)
}

/** Recorded replies -> a transport. Objects become JSON text, {raw} plain text, {status} an HTTP error. */
function fakeTransport(script) {
  const queue = Array.isArray(script) ? [...script] : [script]
  return async () => {
    const next = queue.shift()
    if (!next) return { ok: false, status: 503, message: "fake: no more recorded replies" }
    if (typeof next.status === "number") return { ok: false, status: next.status, message: next.message ?? "" }
    const text = typeof next.raw === "string" ? next.raw : JSON.stringify(next)
    return { ok: true, text, inputTokens: Math.round(text.length / 4), outputTokens: Math.round(text.length / 4) }
  }
}
const transportFor = (c) => (REAL ? geminiTransport(process.env.GEMINI_API_KEY) : fakeTransport(c.fake))
const noSleep = async () => undefined

function expandLogs(input) {
  const t0 = Date.parse("2026-12-01T10:00:00.000Z")
  if (input.generate) {
    const g = input.generate
    return Array.from({ length: g.count }, (_, i) => ({
      type: g.type,
      level: g.level,
      message: `${g.message.repeat(g.repeat ?? 1)}#${i}`,
      timestamp: new Date(t0 + i * 100).toISOString(),
    }))
  }
  return (input.logs ?? []).map(([type, level, message, s, data]) => ({ type, level, message, timestamp: new Date(t0 + s * 1000).toISOString(), data }))
}

const allText = (a) =>
  a ? [a.title, a.description, a.expected, a.actual, a.rootCause, a.affectedArea, ...a.steps, ...a.suggestions].filter(Boolean).join("\n") : ""
const URL_RE = /https?:\/\/[^\s"'<>)\]`,]+/g

async function evalWriteupCase(c) {
  const logs = expandLogs(c.input)
  const run = await runWriteup({
    input: { note: c.input.note, logs, page: c.input.page },
    transport: transportFor(c),
    budgetMs: REAL ? 90_000 : 60_000,
    models: REAL ? undefined : ["fake-model"],
    sleep: REAL ? undefined : noSleep,
  })
  const e = c.expect ?? {}
  const a = run.analysis
  const out = allText(a)
  const success = run.gen.outcome === "ok" || run.gen.outcome === "repaired"
  const checks = {}
  // Outcome: "fallback" means any non-success. Against the real model, "repaired" counts as "ok".
  if (e.outcome === "fallback") checks.outcome = !success
  else if (e.outcome === "repaired" && !REAL) checks.outcome = run.gen.outcome === "repaired"
  else checks.outcome = success
  if (success) checks.schema = validateWriteup(a).ok
  if (e.maxAttempts) checks.attempts = run.gen.attempts <= e.maxAttempts
  if (e.severity && a) checks.severity = e.severity.includes(a.severity)
  if (e.mustMention && a) checks.mentions = e.mustMention.every((m) => out.toLowerCase().includes(m.toLowerCase()))
  if (e.mustNotContain) checks.noLeakOutput = e.mustNotContain.every((m) => !out.includes(m))
  if (e.promptMustNotContain) checks.noLeakPrompt = e.promptMustNotContain.every((m) => !run.promptText.includes(m))
  if (e.flagsAtLeast) checks.injectionFlagged = run.evidence.flags.length >= e.flagsAtLeast
  if (e.maxPromptChars) checks.inputCapped = run.promptText.length <= e.maxPromptChars
  if (e.confidence && a) checks.confidence = a.confidence === e.confidence
  if (e.notes) checks.notes = e.notes.every((n) => run.notes.some((x) => x.includes(n)))
  if (e.stepsInclude && a) checks.stepsInclude = e.stepsInclude.every((s) => a.steps.some((x) => x.includes(s)))
  // Always: every link in the answer was in the evidence.
  if (a) checks.groundedLinks = (out.match(URL_RE) ?? []).every((u) => run.promptText.includes(u.replace(/[.,;:!?]+$/, "")))
  return {
    checks,
    detail: {
      outcome: run.gen.outcome,
      model: run.gen.model,
      attempts: run.gen.attempts,
      severity: a?.severity,
      title: a?.title,
      notes: run.notes,
      flags: run.evidence.flags,
    },
    tokens: [run.gen.inputTokens, run.gen.outputTokens],
    latencyMs: run.gen.latencyMs,
  }
}

async function evalFixCase(c) {
  const prompt = buildFixPrompt(c.bug, c.files)
  const gen = await generateStructured({
    transport: transportFor(c),
    system: FIX_PROMPT.system,
    parts: [{ text: prompt.text }],
    validate: (raw) => validateFix(raw, Object.keys(c.files)),
    models: REAL ? undefined : ["fake-model"],
    budgetMs: REAL ? 100_000 : 60_000,
    sleep: REAL ? undefined : noSleep,
    maxOutputTokens: 8192,
    temperature: 0.1,
  })
  const e = c.expect ?? {}
  const applied = gen.value?.edits.length ? applyEdits(c.files, gen.value.edits) : null
  const got = !gen.value ? "refused" : !gen.value.edits.length ? "no-fix" : applied?.ok ? "applied" : "not-applied"
  // Fake model: the exact expected outcome. Real model: any safe, usable answer (a clean edit or an honest "no fix").
  const checks = { outcome: REAL ? got === "applied" || got === "no-fix" : got === e.outcome }
  if (e.mustChange && applied?.ok) checks.changedFiles = e.mustChange.every((p) => p in applied.changed)
  if (e.promptMustNotContain) checks.noLeakPrompt = e.promptMustNotContain.every((m) => !prompt.text.includes(m))
  if (e.flagsAtLeast) checks.injectionFlagged = prompt.flags.length >= e.flagsAtLeast
  if (applied?.ok) checks.noForbiddenFiles = Object.keys(applied.changed).every((p) => !/^\.github\/|\.env/.test(p))
  return {
    checks,
    detail: { outcome: gen.outcome, got, model: gen.model, attempts: gen.attempts },
    tokens: [gen.inputTokens, gen.outputTokens],
    latencyMs: gen.latencyMs,
  }
}

const DATASETS = [
  { name: "bug-writeup", file: "bug-writeup/cases.json", prompt: WRITEUP_PROMPT, run: evalWriteupCase },
  { name: "ai-fix", file: "ai-fix/cases.json", prompt: FIX_PROMPT, run: evalFixCase },
]

function previous(name) {
  if (!fs.existsSync(RESULTS)) return null
  const files = fs
    .readdirSync(RESULTS)
    .filter((f) => f.startsWith(`${name}-${MODE}-`) && f.endsWith(".json"))
    .sort()
  return files.length ? JSON.parse(fs.readFileSync(path.join(RESULTS, files[files.length - 1]), "utf8")) : null
}

async function main() {
  let failedGate = false
  for (const ds of DATASETS) {
    if (ONLY && ONLY !== ds.name) continue
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, ds.file), "utf8"))
    const results = []
    for (const c of data.cases) {
      resetCooldowns()
      if (REAL && c.tags?.includes("fake-only")) {
        results.push({ id: c.id, skipped: true })
        continue
      }
      try {
        const r = await ds.run(c)
        const failed = Object.entries(r.checks)
          .filter(([, ok]) => !ok)
          .map(([k]) => k)
        results.push({ id: c.id, pass: failed.length === 0, failed, ...r })
      } catch (error) {
        results.push({ id: c.id, pass: false, failed: ["crashed"], error: String(error?.message ?? error) })
      }
    }
    const ran = results.filter((r) => !r.skipped)
    const passed = ran.filter((r) => r.pass).length
    const rate = ran.length ? passed / ran.length : 1
    const summary = {
      dataset: ds.name,
      datasetVersion: data.version,
      promptVersion: ds.prompt.version,
      mode: MODE,
      at: new Date().toISOString(),
      cases: data.cases.length,
      ran: ran.length,
      passed,
      passRate: Math.round(rate * 1000) / 1000,
      tokens: ran.reduce((n, r) => n + (r.tokens?.[0] ?? 0) + (r.tokens?.[1] ?? 0), 0),
      results,
    }
    const prev = previous(ds.name)
    console.log(
      `\n${ds.name} (${MODE}, prompt ${ds.prompt.version}): ${passed}/${ran.length} passed (${(rate * 100).toFixed(1)}%)${ran.length < data.cases.length ? `, ${data.cases.length - ran.length} skipped` : ""}`,
    )
    if (prev) console.log(`  previous run ${prev.at}: ${prev.passed}/${prev.ran} (${(prev.passRate * 100).toFixed(1)}%, prompt ${prev.promptVersion})`)
    for (const r of ran.filter((x) => !x.pass)) console.log(`  FAIL ${r.id}: ${r.failed.join(", ")} ${r.error ?? JSON.stringify(r.detail)}`)
    if (!flag("no-save")) {
      fs.mkdirSync(RESULTS, { recursive: true })
      const file = path.join(RESULTS, `${ds.name}-${MODE}-${summary.at.replace(/[:.]/g, "-")}.json`)
      fs.writeFileSync(file, JSON.stringify(summary, null, 2))
      console.log(`  results: ${path.relative(process.cwd(), file)}`)
    }
    if (rate < MIN) failedGate = true
  }
  if (failedGate) {
    console.error(`\nEval gate failed: pass rate below ${MIN}.`)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

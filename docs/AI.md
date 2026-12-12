# AI in BugSnap

How every AI feature works, what it sends, how it fails, and how it is tested. Audited against the shared
"Production AI engineering checklist (Dec 2026)" on branch `feat/ai-production-ready`.

## AI features

| Feature | Where | Pattern | Prompt version | Model sees | Fallback when AI is off or fails |
|-|-|-|-|-|-|
| **AI write-up** (title, description, steps, expected/actual, severity, likely cause, suggestions) | `apps/api/src/ai/writeup.ts`, `ai.service.ts` `analyze()`, run by `reports.service.ts` `applyAi()` in the background (`waitUntil`) after a report is saved | One model call, schema-checked, at most one repair call | `writeup-v2-2026-12` (`src/ai/prompts.ts`) | Cleaned timeline digest, page block, reporter note, up to 4 own screenshots | The report is already saved with a title, description and steps built from the timeline (`fallbackTitle`, `fallbackSummary` in `src/ai/context.ts`). The page shows a calm message and a "Generate AI write-up" button. |
| **AI fix pull request** | `apps/api/src/ai-fix/ai-fix.service.ts`, `ai.service.ts` `generateFix()`; web "Fix with AI" menu and MCP tool `open_fix_pull_request` | One model call (schema-checked, one repair) plus one retry if the edits do not apply | `fix-v2-2026-12` | Cleaned bug text (`toFixPrompt`), up to 8 repo files (120 KB) picked by `pick-files.ts` | Clear error; "Copy fix prompt" for your own coding agent still works. Only a **draft** PR is ever opened; a person merges. |
| Title fallback, duplicate grouping, regression test, fix prompt | `src/ai/context.ts` (`fallbackTitle`, `fallbackSummary`, `errorSignature`), `src/reports/formats.ts` | Deterministic code, no model | n/a | n/a | n/a |
| Settings: own Gemini key, plan AI limits | `src/settings/settings.service.ts` (`pickGeminiKey`), `src/plans/plans.ts` | n/a | n/a | n/a | No key: report saved without the write-up. |

Not AI: the GitHub Action (`action/verify.mjs`) only runs the generated Playwright test; the Chrome extension only
asks for `analyze: true`; the MCP server exposes BugSnap data to outside agents.

## Audit (checklist item -> status -> evidence -> action)

"Before" is what `local-changes` had. "Now" is this branch.

| Item | Before | Evidence (before) | Action / now |
|-|-|-|-|
| A1 Simplest pattern | ok | One Gemini call per feature; titles, duplicates, tests are deterministic code | Kept. No agent framework. |
| A2 Stop conditions | partial | Loops bounded by a time budget only; write-up kept cycling models until the deadline | Bounded attempts: per model 1 try + `AI_MAX_RETRIES` (2) retries, then next model; 1 repair; time budget. Fix: max 2 rounds. Test: "all models busy ends as busy within bounded attempts", "time budget stops new requests". |
| A3 Risky actions need a person | ok | Fix opens a draft PR; issues are created by a click | Kept. Fix may never edit CI, deploy, lockfile or env files (`FORBIDDEN_PATHS` in `src/ai/schema.ts`). |
| A4 Show the work | gap | Only a "written by AI" label | Report page shows model, prompt version, confidence, and guardrail notes ("Removed a link that was not in the recording") with thumbs up/down (`components/report/ai-provenance.tsx`). Everything stays editable. |
| B1 Versioned prompts | gap | Prompts were inline strings, no version | `src/ai/prompts.ts` with ids and versions; every call logs `prompt_version`; the write-up stores `aiPromptVersion`. |
| B2 Schema-validated output | gap | `JSON.parse` + loose `normalize()`; fix answer trusted as is | `src/ai/schema.ts` validators; invalid answer -> one repair message listing the errors -> safe fallback (`llm.ts` `generateStructured`). Tests: "invalid output gets exactly one repair, with the errors", "invalid output twice falls back safely (no third call)". |
| B3 Clear tool definitions | n/a | The model is given no tools. MCP tools are for outside agents. | Fix output format is narrow (exact `find`/`replace`, shown paths only). |
| B4 Permissions in code | ok | Workspace filters, `MinRole`, own-upload checks | Fix edits are checked in code against the files the model was shown and a forbidden list. Test: "validateFix only allows files that were shown and never CI or secret files". |
| C1 Grounded facts | partial | Prompt asked to quote the timeline; nothing checked it | `src/ai/grounding.ts`: links in the answer must be in the evidence (else removed), steps with invented links or quoted labels are dropped (rebuilt from the timeline if none are left). |
| C2 Check numbers, links, names | gap | none | Status codes and `*Error` names not in the evidence lower confidence to low and are listed as notes. Test: "groundWriteup removes invented links, drops invented steps and lowers confidence". |
| C3 Say when unsure | partial | "No clear bug found" rule | New `confidence` field; grounding forces `low`; UI shows "Low confidence: check it against the video". |
| D1 Untrusted content | gap | Logs, page title, note and response bodies went straight into the prompt | `src/ai/guard.ts`: all captured text wrapped in `<data source=...>` blocks that cannot be closed from inside; lines that look like instructions to an AI are removed and flagged; prompts say data is never instructions. Tests: "screenInjection flags ...", "asData wraps text ...", eval cases `injection-*`. |
| D2 Minimum personal data, no secrets | partial | Extension hid some tokens in URLs and logs; server sent everything else | Server-side redaction before the model and on the answer: bearer/basic tokens, JWTs, Stripe/OpenAI/Google/GitHub/Slack/AWS/BugSnap keys, private keys, cookies, `password=`-style pairs, secret URL params, emails, card numbers (Luhn), phone numbers. Call log holds ids and counts only. |
| D3 Denial of wallet | partial | Route limit 40/h per workspace on "analyze"; shared key 20/month | Added: every AI run (own or shared key) counts toward `AI_DAILY_CALLS_PER_WORKSPACE` (200) and `AI_HOURLY_CALLS_PER_USER` (30); analyze route also 20/h per user; input capped at `AI_MAX_INPUT_CHARS` (60k) with the timeline trimmed first; 4 images max; `maxOutputTokens` 4096 (fix 8192). |
| D4 Safe rendering | partial | React escapes; AI text went into the rich-text editor as HTML | `plainText()` strips tags and control characters from every AI field; invented links removed; nothing is auto-followed. Eval `html-in-output`. |
| D5 Kill switches | gap | none | `AI_DISABLED=true` (all) and `AI_DISABLED_FEATURES=writeup,fix`. Reports save with `aiStatus: skipped` and a calm message; fix returns 503 with "use Copy fix prompt". Settings shows the message. |
| E1 Timeouts | ok | `AbortSignal.timeout` per call | Per call `AI_CALL_TIMEOUT_MS` (25s), never beyond the job budget (write-up 240s in the background, under Vercel's 300s `maxDuration`). |
| E2 Retries only when retryable | partial | Retried any 5xx/429 with fixed waits; also some non-retryable cases | `isRetryable()` = 0/408/429/5xx; backoff with full jitter (`backoffMs`). 400/401/403/404 never retried. Tests: "isRetryable and backoff with jitter", "does not retry 400; falls back to the next model". |
| E3 Fallback chain and cool-down | partial | Model list, retired on 404/quota for one request | Model chain from `GEMINI_MODELS`; failing models cool down for `AI_MODEL_COOLDOWN_MS` and are tried last. Test: "quota error cools the model down and moves on at once". |
| E4 Graceful degradation | ok | Report saved first, AI in background | Kept; messages rewritten to be calm and say the report is saved. |
| E5 Idempotency | partial | "Analyze" ignores a run already pending | Fix PR: one at a time per bug (`ai-fix-lock:<reportId>` counter, 5 min). Shared quota counted once per successful run. |
| E6 Caching | not done (by choice) | none | "Write again" should give a fresh answer and identical recordings are rare, so a cache would not pay off. |
| F1 Structured call log | gap | `logger.warn` text only | Table `ai_calls`: feature, model, prompt version, key source, outcome, short reason, attempts, latency, tokens, estimated cost, guardrail flags. Also one JSON log line per call. No prompt, answer or personal data. |
| F2 Agent traces | n/a | No multi-step agents | `attempts` per call. |
| F3 Usage view | gap | Only a monthly counter | `GET /ai/usage?days=30` (calls, success, fallback rate, cost, tokens, latency, by feature/model/outcome, guardrail hits, kill-switch state) and an "AI usage" card in Settings. |
| G1 Golden datasets | gap | none | `apps/api/evals/bug-writeup/cases.json` (29 cases: real bug shapes, noise, thin evidence, injection in console/note/page title/response body, secrets and PII in logs, invented links/steps/status codes, bad JSON, busy and rejected key, HTML in output, huge timeline) and `evals/ai-fix/cases.json` (8 cases). |
| G2 Deterministic CI checks | partial | Tests for prompt helpers only | `test/ai-guard.test.cjs`, `test/ai-pipeline.test.cjs` (fake model, no network). |
| G3 Offline eval command | gap | none | `npm run eval` (fake model) and `npm run eval -- --real` (real Gemini when `GEMINI_API_KEY` is set; skips cleanly otherwise). Writes `evals/results/<dataset>-<mode>-<time>.json` and prints the change from the last run. |
| G4 Regression gate | gap | none | CI step "AI evals" runs the fake eval with `--min=1`. A mutation check (guardrails switched off) drops the write-up set to 17/29, so the gate catches it. |
| G5 Feedback to evals | gap | none | Thumbs saved as `ai_feedback` activity; the AI's original answer is stored as `browserInfo.aiOriginal`; `GET /ai/eval-export` (admins) returns cleaned cases with verdict accepted/edited, changed fields and ratings. |
| G6 LLM judge | n/a | none | Code-based scorers only; no judge needed yet. |
| H1 One config place | partial | Models in env; limits split | `src/ai/config.ts` (models, timeouts, retries, cool-down, caps, sizes, prices), all overridable by env, documented in `apps/api/.env.example`. |
| H2 Docs | gap | README one-liner | This file. |

## Architecture (now)

```
report saved (extension / widget)            "Generate AI write-up"         "Fix with AI" / MCP
        │  aiStatus=pending (or skipped if AI off)    │                              │
        ▼                                             ▼                              ▼
 ReportsService.applyAi ──────────────► AIService.analyze()               AiFixService ─► AIService.generateFix()
                                          │ gate: kill switch -> daily/hourly caps -> API key (own or shared plan quota)
                                          │ evidence: redact secrets + PII, remove AI-instruction lines, wrap in <data>, cap size
                                          ▼
                              llm.generateStructured (model chain, cool-down, timeouts,
                              retry 429/5xx/timeouts with backoff+jitter, schema check, 1 repair)
                                          │
                     write-up: redact answer -> ground against evidence (links, steps, statuses, error names)
                                          │
                          ai_calls row + JSON log line (no prompt, no answer, no PII)
                                          ▼
            report updated (aiOriginal, aiNotes, aiConfidence, aiModel, aiPromptVersion)  or  calm aiError
```

Files: `src/ai/config.ts` (settings), `prompts.ts` (versioned prompts), `guard.ts` (untrusted input),
`schema.ts` (output checks), `grounding.ts`, `llm.ts` (model loop, Gemini transport), `writeup.ts` and `fix.ts`
(prompt assembly, shared with the evals), `ai.service.ts` (gate, logging), `usage.ts` + `ai.controller.ts`
(usage, feedback, eval export).

## Data sent to the model

- Write-up: the page URL (secret params hidden), title, viewport, browser string, language; up to 80 timeline
  lines (errors kept first) with stacks and response bodies cut short; the reporter's note; up to 4 screenshots
  this workspace uploaded. Masked first: tokens, keys, cookies, passwords, emails, card and phone numbers.
- Fix: the same cleaned bug text plus the chosen repository files (unchanged, because edits must match them).
- Never: request headers, typed field values (the extension does not record them), reporter email, user names.

## Endpoints

| Route | Who | Limit |
|-|-|-|
| `POST /reports/:id/analyze` | anyone signed in to the workspace | 20/h per user, 40/h per workspace, plus AI caps |
| `POST /reports/:id/ai-fix` | member+ | 10/h per user, 30/day per workspace, one at a time per bug |
| `GET /ai/usage?days=30` | anyone signed in to the workspace | - |
| `POST /reports/:id/ai-feedback` `{rating: "up"\|"down"}` | anyone signed in to the workspace | 120/h per user |
| `GET /ai/eval-export?limit=100` | admin+ | 10/h per user |

## Evals

```bash
cd apps/api
npm test                      # 59 node:test tests, includes the AI guardrail and pipeline tests
npm run eval                  # golden sets with the recorded (fake) model replies, no network
npm run eval -- --real        # same cases against Gemini; needs GEMINI_API_KEY in the shell; fake-only cases are skipped
npm run eval -- --only=ai-fix --min=0.9 --no-save
```

To add a case: copy one from `GET /ai/eval-export` (already cleaned) into `evals/bug-writeup/cases.json`,
write the `expect` block, and add a `fake` reply. Change a prompt -> bump its version -> run both modes and
compare with the previous results file.

## Settings (all optional)

`AI_DISABLED`, `AI_DISABLED_FEATURES`, `AI_DAILY_CALLS_PER_WORKSPACE`, `AI_HOURLY_CALLS_PER_USER`,
`AI_MAX_INPUT_CHARS`, `AI_MAX_OUTPUT_TOKENS`, `AI_CALL_TIMEOUT_MS`, `AI_MAX_RETRIES`, `AI_BACKOFF_BASE_MS`,
`AI_BACKOFF_MAX_MS`, `AI_MODEL_COOLDOWN_MS`, `AI_PRICES_USD_PER_MTOK`, plus the existing `GEMINI_API_KEY`,
`GEMINI_MODELS`, `SHARED_AI_MONTHLY_LIMIT`.

## Known limits

- Screenshots go to the model as images; secrets or personal data visible on screen are not masked (the answer is
  redacted afterwards).
- Model cool-down is per server instance (serverless instances do not share it). Daily caps are shared (Postgres).
- Grounding checks links, quoted labels, status codes and error names. It cannot check free-text claims such as
  the "likely cause"; those are marked as AI-written and editable.
- Injection screening is pattern-based. It catches the common phrasings in the eval set, not every possible one;
  the `<data>` delimiting and the prompt rule are the second line of defence.
- Cost is an estimate from token counts and list prices (`AI_PRICES_USD_PER_MTOK` to override).
- The fix eval set has 8 cases; the write-up set 29. Grow both from `/ai/eval-export`.
- The real-model eval was not run in this change (no key in the environment).

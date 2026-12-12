// Prompt assembly for the AI fix PR. Pure, so the evals use exactly what production sends.
import { asData, cleanUntrusted } from "./guard"

/** The bug text is untrusted (cleaned, delimited). Repo files are delimited as data but not changed (edits must match them). */
export function buildFixPrompt(bugText: string, files: Record<string, string>, feedback = "") {
  const bug = cleanUntrusted(bugText.slice(0, 20_000))
  const text = [
    "## The bug",
    asData("bug_report", bug.text),
    "",
    "## Files from the repository",
    ...Object.entries(files).map(([p, t]) => asData(`repo_file ${p.replace(/"/g, "")}`, t)),
    feedback,
  ].join("\n")
  return { text, flags: bug.flags, secrets: bug.secrets, pii: bug.pii }
}

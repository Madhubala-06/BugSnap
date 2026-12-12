"use client"

import { useCrumbs } from "@/components/shell/workspace-data"
import { useState, useEffect } from "react"
import { Eye, EyeOff, Check, Loader2, Trash2, Puzzle, LogOut } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { API_URL, authFetch, signOut } from "@/lib/auth"
import { useMe } from "@/components/auth-gate"
import { AgentKeys } from "@/components/agent-keys"
import { getAiUsage, saveGithubRepo, renameWorkspace, updateProfile, type AiUsage } from "@/lib/api"
import { can } from "@/lib/auth"
import { toast } from "sonner"

const EXTENSION_URL = process.env.NEXT_PUBLIC_EXTENSION_URL || ""

export default function SettingsPage() {
  useCrumbs([{ label: "Settings" }])
  const me = useMe()
  const [geminiKey, setGeminiKey] = useState("")
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [savedHint, setSavedHint] = useState("")
  const [usingServerKey, setUsingServerKey] = useState(false)
  const [usage, setUsage] = useState<{ used: number; limit: number } | null>(null)
  const [repo, setRepo] = useState("")
  const [repoMsg, setRepoMsg] = useState<string | null>(null)
  const isAdmin = can(me, "admin")
  const [name, setName] = useState(me?.name ?? "")
  const [notify, setNotify] = useState(me?.notifyEmail ?? true)
  const [wsName, setWsName] = useState(me?.workspace.name ?? "")
  const [error, setError] = useState<string | null>(null)

  const load = () =>
    authFetch(`${API_URL}/settings/gemini-key`)
      .then((res) => res.json())
      .then((data) => {
        setSavedHint(data.key ?? "")
        setUsingServerKey(Boolean(data.usingServerKey))
        setUsage({ used: data.sharedUsed ?? 0, limit: data.sharedLimit ?? 0 })
        setRepo((r) => r || data.githubRepo || "")
      })
      .catch(() => undefined)

  useEffect(() => {
    load()
  }, [])

  const handleSaveKey = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await authFetch(`${API_URL}/settings/gemini-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: geminiKey }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.message || "Could not save the key")
      }
      setGeminiKey("")
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
      load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the key")
    } finally {
      setSaving(false)
    }
  }

  const handleRemoveKey = async () => {
    await authFetch(`${API_URL}/settings/gemini-key`, { method: "DELETE" })
    load()
  }

  return (
    <div className="p-8 max-w-3xl">
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-foreground">Settings</h1>
        <p className="text-foreground-secondary">Your workspace, the AI key and the Chrome extension</p>
      </div>

      <div className="space-y-6">
        <PlanUsage isAdmin={isAdmin} />
        <AiUsageCard />

        <Card>
          <CardHeader>
            <CardTitle>Your profile</CardTitle>
            <CardDescription>How teammates see you, and which emails you get.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form
              className="flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault()
                await updateProfile({ name })
                toast.success("Name saved")
              }}
            >
              <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Your name" className="max-w-xs" />
              <Button type="submit" variant="outline" disabled={!name.trim() || name === me?.name}>
                Save
              </Button>
            </form>
            <label className="flex cursor-pointer items-start gap-3 text-sm">
              <input
                type="checkbox"
                checked={notify}
                onChange={async (e) => {
                  setNotify(e.target.checked)
                  await updateProfile({ notifyEmail: e.target.checked })
                  toast.success(e.target.checked ? "Emails on" : "Emails off")
                }}
                className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
              />
              <span>
                <span className="block text-foreground">Email me when a bug is assigned to me or someone @mentions me</span>
                <span className="block text-xs text-foreground-muted">Sent to {me?.email}</span>
              </span>
            </label>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Workspace</CardTitle>
            <CardDescription>{isAdmin ? "The name your team sees." : "Only admins can rename the workspace."}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault()
                try {
                  await renameWorkspace(wsName)
                  window.location.reload()
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Could not rename")
                }
              }}
            >
              <Input value={wsName} onChange={(e) => setWsName(e.target.value)} disabled={!isAdmin} aria-label="Workspace name" className="max-w-xs" />
              {isAdmin && (
                <Button type="submit" variant="outline" disabled={!wsName.trim() || wsName === me?.workspace.name}>
                  Rename
                </Button>
              )}
            </form>
          </CardContent>
        </Card>

        <Card id="extension">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Puzzle className="h-5 w-5 text-primary" />
              Record a bug with the Chrome extension
            </CardTitle>
            <CardDescription>Reports are created from the extension. It records your screen, clicks, console and network.</CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="list-decimal space-y-2 pl-5 text-sm text-foreground-secondary">
              <li>
                {EXTENSION_URL ? (
                  <a href={EXTENSION_URL} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                    Install BugSnap for Chrome
                  </a>
                ) : (
                  <>
                    Install the BugSnap extension (load the built folder in <span className="font-mono text-foreground">chrome://extensions</span> with
                    Developer mode on).
                  </>
                )}
              </li>
              <li>
                Click the BugSnap icon and sign in with <span className="text-foreground">{me?.email}</span>.
              </li>
              <li>Open the page with the bug, press Record, show the bug, then press Stop.</li>
              <li>The report shows up here with the video, timeline and AI write-up.</li>
            </ol>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>AI write-ups</CardTitle>
            <CardDescription>BugSnap uses Google Gemini to turn a recording into a bug report.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <label className="text-sm font-medium text-foreground" htmlFor="gemini-key">
              Gemini API key for this workspace
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input
                  disabled={!isAdmin}
                  id="gemini-key"
                  type={showKey ? "text" : "password"}
                  value={geminiKey}
                  onChange={(e) => setGeminiKey(e.target.value)}
                  placeholder={savedHint ? `Saved: ${savedHint} (type a new key to replace it)` : "AIza..."}
                  className="pr-10"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={() => setShowKey(!showKey)}
                  aria-label={showKey ? "Hide key" : "Show key"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-foreground-muted hover:text-foreground"
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <Button onClick={handleSaveKey} disabled={saving || !geminiKey}>
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : saved ? <Check className="h-4 w-4" /> : "Save key"}
              </Button>
              {savedHint && (
                <Button variant="outline" onClick={handleRemoveKey} aria-label="Remove key">
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <p className="text-xs text-foreground-muted">
              {savedHint
                ? "Your key is stored encrypted and only used for this workspace. No BugSnap limit."
                : usingServerKey && usage
                  ? `Using BugSnap's free AI: ${usage.used} of ${usage.limit} write-ups used this month. Add your own key for unlimited write-ups.`
                  : "No key saved. Reports are still created, just without the AI write-up."}{" "}
              Get a free key at{" "}
              <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                aistudio.google.com/apikey
              </a>
              .
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>GitHub</CardTitle>
            <CardDescription>
              The repository for the &ldquo;GitHub issue&rdquo; button on reports. Nothing is posted for you: GitHub opens with the issue filled in.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault()
                setRepoMsg(null)
                try {
                  const saved = await saveGithubRepo(repo)
                  setRepo(saved.githubRepo ?? "")
                  setRepoMsg(saved.githubRepo ? "Saved" : "Removed")
                } catch (err) {
                  setRepoMsg(err instanceof Error ? err.message : "Could not save")
                }
              }}
            >
              <Input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="owner/repo"
                aria-label="GitHub repository"
                className="max-w-xs"
                disabled={!isAdmin}
              />
              {isAdmin && (
                <Button type="submit" variant="outline">
                  Save
                </Button>
              )}
            </form>
            {repoMsg && (
              <p className="mt-2 text-sm text-foreground-secondary" role="status">
                {repoMsg}
              </p>
            )}
          </CardContent>
        </Card>

        <AgentKeys />

        <Card>
          <CardHeader>
            <CardTitle>Account</CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between gap-4">
            <div className="min-w-0 text-sm">
              <p className="text-foreground">{me?.email}</p>
              <p className="text-foreground-muted">{me?.workspace.name}</p>
            </div>
            <Button variant="outline" onClick={() => signOut()} className="gap-2">
              <LogOut className="h-4 w-4" /> Sign out
            </Button>
          </CardContent>
        </Card>

        <YourData email={me?.email ?? ""} />
      </div>
    </div>
  )
}

/** Download everything we hold about you, or delete your account. */
function YourData({ email }: { email: string }) {
  const [exporting, setExporting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [typed, setTyped] = useState("")
  const [deleting, setDeleting] = useState(false)

  const exportData = async () => {
    setExporting(true)
    try {
      const res = await authFetch(`${API_URL}/account/export`)
      if (!res.ok) throw new Error()
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement("a")
      a.href = url
      a.download = "bugsnap-my-data.json"
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      toast.error("Could not export your data")
    } finally {
      setExporting(false)
    }
  }

  const deleteAccount = async () => {
    setDeleting(true)
    const res = await authFetch(`${API_URL}/account`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmEmail: typed }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      toast.error(typeof data.message === "string" ? data.message : "Could not delete your account")
      setDeleting(false)
      return
    }
    localStorage.removeItem("bugsnap_token")
    window.location.href = "/?account=deleted"
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Your data</CardTitle>
        <CardDescription>Download a copy of everything BugSnap holds about you, or delete your account.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button variant="outline" onClick={exportData} disabled={exporting} className="gap-2">
          {exporting && <Loader2 className="h-4 w-4 animate-spin" />}Export my data
        </Button>
        <div className="rounded-lg border border-red-500/25 bg-red-500/[0.04] p-4">
          <p className="text-sm font-medium text-foreground">Delete account</p>
          <p className="mt-1 text-sm text-foreground-muted">
            Workspaces where you are the only member are deleted with all their bugs, videos and screenshots. In shared workspaces your bug reports stay for the
            team (without your name). This cannot be undone.
          </p>
          {!confirming ? (
            <Button variant="outline" onClick={() => setConfirming(true)} className="mt-3 gap-2 border-red-500/40 text-red-400 hover:bg-red-500/10">
              <Trash2 className="h-4 w-4" /> Delete my account
            </Button>
          ) : (
            <div className="mt-3 space-y-2">
              <p className="text-sm text-foreground-secondary">
                Type <span className="font-mono text-foreground">{email}</span> to confirm.
              </p>
              <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={email} autoFocus />
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    setConfirming(false)
                    setTyped("")
                  }}
                >
                  Cancel
                </Button>
                <Button
                  onClick={deleteAccount}
                  disabled={deleting || typed.trim().toLowerCase() !== email.toLowerCase()}
                  className="gap-2 bg-red-600 text-white hover:bg-red-700"
                >
                  {deleting && <Loader2 className="h-4 w-4 animate-spin" />}Delete forever
                </Button>
              </div>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

type Usage = {
  plan: { id: string; name: string; videoDays: number | null }
  proInterest: boolean
  ownAiKey: boolean
  reports: { used: number; limit: number | null }
  members: { used: number; pending: number; limit: number | null }
  ai: { used: number; limit: number | null }
  videos: { count: number; keptDays: number | null }
  resetsOn: string
}

function Meter({ label, used, limit, note }: { label: string; used: number; limit: number | null; note?: string }) {
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-sm">
        <span className="text-foreground-secondary">{label}</span>
        <span className="font-mono text-[13px] text-foreground">
          {used}
          {limit != null ? ` / ${limit}` : ""}
        </span>
      </div>
      {limit != null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-background-secondary">
          <div className={`h-full rounded-full ${pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-primary"}`} style={{ width: `${pct}%` }} />
        </div>
      )}
      {note && <p className="mt-1 text-xs text-foreground-muted">{note}</p>}
    </div>
  )
}

/** What this workspace's plan allows and how much is used this month. */
function PlanUsage({ isAdmin }: { isAdmin: boolean }) {
  const [u, setU] = useState<Usage | null>(null)
  const [joining, setJoining] = useState(false)
  useEffect(() => {
    authFetch(`${API_URL}/workspace/usage`)
      .then(async (r) => r.ok && setU(await r.json()))
      .catch(() => undefined)
  }, [])
  if (!u) return null
  const resets = new Date(u.resetsOn).toLocaleDateString(undefined, { day: "numeric", month: "short" })
  return (
    <Card id="plan">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Plan and usage
          <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">{u.plan.name}</span>
        </CardTitle>
        <CardDescription>Monthly limits reset on {resets}.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <Meter label="Bug reports this month" used={u.reports.used} limit={u.reports.limit} />
          <Meter
            label="People"
            used={u.members.used + u.members.pending}
            limit={u.members.limit}
            note={u.members.pending ? `${u.members.pending} invited` : undefined}
          />
          <Meter
            label="AI write-ups"
            used={u.ai.used}
            limit={u.ownAiKey ? null : u.ai.limit}
            note={u.ownAiKey ? "Your own Gemini key: no BugSnap limit" : undefined}
          />
        </div>
        <p className="text-xs text-foreground-muted">
          Videos are kept {u.plan.videoDays ?? "forever"}
          {u.plan.videoDays ? " days" : ""}. After that the steps, logs and screenshots stay; only the video is removed.
        </p>
        {u.plan.id === "free" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary/[0.05] p-4">
            <div className="text-sm">
              <p className="font-medium text-foreground">BugSnap Pro</p>
              <p className="text-foreground-muted">Unlimited bug reports, 50 people, 1,000 AI write-ups a month, videos kept a year.</p>
            </div>
            {u.proInterest ? (
              <span className="text-sm text-emerald-500">You are on the waitlist. We will email you.</span>
            ) : (
              <Button
                disabled={!isAdmin || joining}
                onClick={async () => {
                  setJoining(true)
                  const r = await authFetch(`${API_URL}/workspace/pro-interest`, { method: "POST" })
                  if (r.ok) {
                    setU({ ...u, proInterest: true })
                    toast.success("You are on the Pro waitlist")
                  } else toast.error("Could not join the waitlist")
                  setJoining(false)
                }}
              >
                Join the Pro waitlist
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

const FEATURE_LABEL: Record<string, string> = { writeup: "AI write-ups", fix: "AI fix pull requests" }

/** AI calls in the last 30 days: how often it worked, what it cost, what the guardrails caught. */
function AiUsageCard() {
  const [u, setU] = useState<AiUsage | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    getAiUsage(30)
      .then(setU)
      .catch(() => setError(true))
  }, [])
  const off = u ? Object.entries(u.features).filter(([, f]) => !f.on) : []
  return (
    <Card id="ai-usage">
      <CardHeader>
        <CardTitle>AI usage</CardTitle>
        <CardDescription>Every AI run in this workspace in the last 30 days. Reports are always saved, even when the AI cannot help.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error ? (
          <p className="text-sm text-foreground-muted">Could not load AI usage. Try again later.</p>
        ) : !u ? (
          <div className="flex items-center gap-2 text-sm text-foreground-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading
          </div>
        ) : (
          <>
            {off.map(([name, f]) => (
              <p key={name} role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm text-foreground-secondary">
                {f.message}
              </p>
            ))}
            {u.calls === 0 ? (
              <p className="text-sm text-foreground-muted">No AI runs yet. Record a bug and the AI writes the report for you.</p>
            ) : (
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Stat label="AI runs" value={String(u.calls)} />
                <Stat label="Worked" value={`${Math.round((u.ok / u.calls) * 100)}%`} note={u.fallbacks ? `${u.fallbacks} fell back` : undefined} />
                <Stat
                  label="Estimated cost"
                  value={`$${u.costUsd.toFixed(u.costUsd < 1 ? 4 : 2)}`}
                  note={`${(u.inputTokens + u.outputTokens).toLocaleString()} tokens`}
                />
                <Stat label="Average time" value={u.avgLatencyMs ? `${(u.avgLatencyMs / 1000).toFixed(1)}s` : "-"} />
              </div>
            )}
            {u.calls > 0 && (
              <ul className="space-y-1 text-xs text-foreground-muted">
                {Object.entries(u.byFeature).map(([name, f]) => (
                  <li key={name}>
                    {FEATURE_LABEL[name] ?? name}: {f.ok} of {f.calls} worked
                  </li>
                ))}
                <li>
                  Guardrails: {u.injectionBlocked} with AI instructions removed, {u.secretsMasked} with secrets hidden, {u.groundingFixed} corrected against the
                  recording
                </li>
              </ul>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <p className="text-xs text-foreground-muted">{label}</p>
      <p className="font-mono text-lg text-foreground">{value}</p>
      {note && <p className="text-xs text-foreground-muted">{note}</p>}
    </div>
  )
}

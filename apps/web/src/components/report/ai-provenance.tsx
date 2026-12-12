"use client"

import { useState } from "react"
import { toast } from "sonner"
import { ShieldCheck, Sparkles, ThumbsDown, ThumbsUp } from "lucide-react"
import { sendAiFeedback, type BugReport } from "@/lib/api"

const CONFIDENCE: Record<string, string> = {
  high: "High confidence",
  medium: "Medium confidence",
  low: "Low confidence: check it against the video",
}

/** Shows how the AI write-up was made (model, confidence, guardrail notes) and lets people rate it. */
export function AiProvenance({ report, canRate }: { report: BugReport; canRate: boolean }) {
  const info = report.browserInfo ?? {}
  const [rating, setRating] = useState<"up" | "down" | null>(null)
  const notes = info.aiNotes ?? []

  const rate = async (value: "up" | "down") => {
    try {
      await sendAiFeedback(report.id, value)
      setRating(value)
      toast.success(value === "up" ? "Thanks. Marked as helpful." : "Thanks. Edit the report and we will learn from your changes.")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save your rating")
    }
  }

  return (
    <section aria-label="About this AI write-up" className="rounded-xl border border-border bg-background-secondary/60 px-4 py-3 text-xs text-foreground-muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-primary">
          <Sparkles className="h-3.5 w-3.5" />
          Written by AI from this recording
        </span>
        {info.aiConfidence && (
          <span className={info.aiConfidence === "low" ? "text-amber-600 dark:text-amber-400" : undefined}>{CONFIDENCE[info.aiConfidence]}</span>
        )}
        {info.aiModel && (
          <span className="font-mono text-[11px]">
            {info.aiModel}
            {info.aiPromptVersion ? ` · ${info.aiPromptVersion}` : ""}
          </span>
        )}
        {canRate && (
          <span className="ml-auto inline-flex items-center gap-1">
            <span className="mr-1">Was it right?</span>
            <button
              type="button"
              aria-label="Helpful"
              aria-pressed={rating === "up"}
              onClick={() => rate("up")}
              className={`grid h-7 w-7 place-items-center rounded-md hover:bg-background-tertiary ${rating === "up" ? "text-primary" : ""}`}
            >
              <ThumbsUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="Not helpful"
              aria-pressed={rating === "down"}
              onClick={() => rate("down")}
              className={`grid h-7 w-7 place-items-center rounded-md hover:bg-background-tertiary ${rating === "down" ? "text-red-400" : ""}`}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
            </button>
          </span>
        )}
      </div>
      {notes.length > 0 && (
        <ul className="mt-2 space-y-1">
          {notes.map((n) => (
            <li key={n} className="flex items-start gap-1.5">
              <ShieldCheck className="mt-px h-3.5 w-3.5 shrink-0 text-emerald-500" />
              {n}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

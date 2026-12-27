"use client"

/**
 * Lead page: the Lead AI's 0–100 score (step 2) with every reason behind it,
 * which way it moved in a week, and a warning when a good lead's customer
 * has gone quiet. Renders nothing while the Lead AI is off or the lead is
 * closed. Text only — nothing rendered as HTML.
 */

import { useEffect, useState } from "react"
import { ArrowDown, ArrowRight, ArrowUp, Target } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"

type Reason = { points: number; text: string }
type Score = {
  points: number
  reasons: Reason[]
  trend: "up" | "down" | "level" | null
  weekAgo: number | null
  goingQuiet: { quietDays: number } | null
}

function tone(points: number): string {
  if (points >= 70) return "bg-rose-50 text-rose-700"
  if (points >= 40) return "bg-amber-50 text-amber-800"
  return "bg-slate-100 text-slate-600"
}

function Trend({ trend, weekAgo }: { trend: Score["trend"]; weekAgo: number | null }) {
  if (!trend || weekAgo === null) return null
  const Icon = trend === "up" ? ArrowUp : trend === "down" ? ArrowDown : ArrowRight
  const color = trend === "up" ? "text-emerald-700" : trend === "down" ? "text-rose-700" : "text-slate-500"
  const words = trend === "up" ? "Up" : trend === "down" ? "Down" : "Level"
  return (
    <span className={`inline-flex items-center gap-0.5 text-[12px] font-medium ${color}`}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {words} from {weekAgo} a week ago
    </span>
  )
}

export function LeadScoreCard({ leadId, refreshKey }: { leadId: string; refreshKey?: unknown }) {
  const [score, setScore] = useState<Score | null>(null)
  const [usualHour, setUsualHour] = useState<string | null>(null)
  const [theirTime, setTheirTime] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Reloads when the lead or anything that moves the score changes; only the newest answer is used.
  useEffect(() => {
    let live = true
    apiFetch(`/api/leads/${encodeURIComponent(leadId)}/score`, { cache: "no-store" })
      .then((res) => res.json() as Promise<{ score: Score | null; usual_hour?: string | null; their_time?: string | null }>)
      .then((body) => {
        if (!live) return
        setError(null)
        setScore(body?.score ?? null)
        setUsualHour(typeof body?.usual_hour === "string" ? body.usual_hour : null)
        setTheirTime(typeof body?.their_time === "string" ? body.their_time : null)
      })
      .catch((err) => {
        console.error("[lead-score] load failed:", err)
        if (live) setError(errorText(err, "Could not load the Lead AI score."))
      })
    return () => {
      live = false
    }
  }, [leadId, refreshKey])

  if (error) {
    return (
      <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
        <p className="text-[12px] text-rose-600" role="alert">{error}</p>
      </div>
    )
  }
  if (!score) return null
  const reasons = Array.isArray(score.reasons) ? score.reasons : []

  return (
    <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
      <div className="mb-2 flex items-center gap-1.5">
        <Target className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Lead AI score</h2>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={`rounded-lg px-2 py-0.5 text-[18px] font-semibold tabular-nums ${tone(score.points)}`}>
          {score.points}
          <span className="text-[12px] font-normal opacity-70"> / 100</span>
        </span>
        <Trend trend={score.trend} weekAgo={score.weekAgo} />
      </div>
      {theirTime && <p className="mt-1.5 text-[12px] text-slate-500">{theirTime}</p>}
      {usualHour && <p className="mt-1.5 text-[12px] text-slate-500">{usualHour}, so that is a good time to reach them.</p>}
      {score.goingQuiet && (
        <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800" role="status">
          Going quiet: a good lead, but the customer has not written for {score.goingQuiet.quietDays} days. A short message now may bring them back.
        </p>
      )}
      {reasons.length > 0 ? (
        <ul className="mt-2 space-y-1" aria-label="Why this score">
          {reasons.map((r, i) => (
            <li key={`${r.text}-${i}`} className="flex items-start gap-2 text-[12px] text-slate-600">
              <span className={`w-9 shrink-0 text-right font-medium tabular-nums ${r.points > 0 ? "text-emerald-700" : "text-rose-700"}`}>
                {r.points > 0 ? `+${r.points}` : `−${Math.abs(r.points)}`}
              </span>
              <span className="min-w-0 break-words">{r.text}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[12px] text-slate-500">Not much is known about this lead yet, so it sits at the starting score.</p>
      )}
    </div>
  )
}

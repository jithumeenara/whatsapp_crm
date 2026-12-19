"use client"

/**
 * "AI notes" in the Inbox side panel: what the assistant has noted about
 * this chat (conversation memory, S2) — so the team can check the notes in
 * "Observe" before they are used in replies. Read-only. Hidden while the
 * memory is off and nothing was noted.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Brain, RefreshCw } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { StageReading, type StageReadingData } from "@/components/leads/stage-reading"
import { NextStepLine, type NextStepData } from "@/components/leads/next-step-line"

type Memory = {
  want: string | null
  facts: Array<{ key: string; value: string; evidence: string }>
  asked: string[]
  shown: string[]
  objections: string[]
  open_action: string | null
  summary: string | null
}
type Payload = {
  mode: "off" | "observe" | "act"
  memory: Memory | null
  updated_at: string | null
  temperature?: "off" | "observe" | "act"
  stage?: StageReadingData | null
  nextStepMode?: "off" | "observe" | "act"
  nextStep?: NextStepData | null
}

export function ConversationMemoryCard({ conversationId }: { conversationId: string }) {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    try {
      const base = `/api/conversations/${encodeURIComponent(conversationId)}`
      // The lead-temperature reading (S5) is extra: if it fails, the notes still show.
      // So is the suggested next step (S6).
      const [res, stage, next] = await Promise.all([
        apiFetch(`${base}/memory`, { cache: "no-store" }),
        apiFetch(`${base}/stage`, { cache: "no-store" })
          .then((r) => r.json() as Promise<{ mode: Payload["temperature"]; reading: StageReadingData | null }>)
          .catch((err) => {
            console.error("[conversation-memory-card] temperature not loaded:", err)
            return null
          }),
        apiFetch(`${base}/next-step`, { cache: "no-store" })
          .then((r) => r.json() as Promise<{ mode: Payload["nextStepMode"]; step: NextStepData | null }>)
          .catch((err) => {
            console.error("[conversation-memory-card] next step not loaded:", err)
            return null
          }),
      ])
      const body = (await res.json()) as Payload
      if (seq === loadSeq.current) setData({ ...body, temperature: stage?.mode, stage: stage?.reading ?? null, nextStepMode: next?.mode, nextStep: next?.step ?? null })
    } catch (err) {
      console.error("[conversation-memory-card] load failed:", err)
      if (seq === loadSeq.current) setError(errorText(err, "Could not load the AI notes."))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [conversationId])

  useEffect(() => {
    setData(null)
    void load()
  }, [load])

  const m = data?.memory ?? null
  if (!error && (!data || (data.mode === "off" && !m))) return null

  const empty = !m || (!m.want && !m.facts?.length && !m.open_action && !m.summary && !m.objections?.length)

  return (
    <div className="border-b border-slate-100 px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <Brain className="h-3 w-3 text-slate-400" aria-hidden="true" />
          <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">AI notes</p>
          {data?.mode === "observe" && (
            <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">Observe</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          aria-label="Refresh AI notes"
          className="flex h-6 w-6 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={loading ? "h-3.5 w-3.5 motion-safe:animate-spin" : "h-3.5 w-3.5"} aria-hidden="true" />
        </button>
      </div>

      {!error && data?.stage && (
        <div className="mb-2">
          <StageReading reading={data.stage} observe={data.temperature === "observe"} />
        </div>
      )}
      {!error && data?.nextStep && (
        <div className="mb-2">
          <NextStepLine step={data.nextStep} observe={data.nextStepMode === "observe"} />
        </div>
      )}
      {error ? (
        <p className="text-[12px] text-rose-600" role="alert">{error}</p>
      ) : empty ? (
        <p className="text-[12px] italic text-slate-400">Nothing noted yet.</p>
      ) : (
        <div className="space-y-2 text-[12px] text-slate-700">
          {m!.want && (
            <p className="break-words"><span className="text-slate-400">Wants: </span>{m!.want}</p>
          )}
          {m!.facts.length > 0 && (
            <ul className="space-y-1">
              {m!.facts.map((f) => (
                <li key={f.key} className="min-w-0">
                  <span className="text-slate-400">{f.key.replace(/_/g, " ")}: </span>
                  <span className="break-words font-medium">{f.value}</span>
                  {f.evidence && <span className="block break-words text-[11px] italic text-slate-400">“{f.evidence}”</span>}
                </li>
              ))}
            </ul>
          )}
          {m!.objections.length > 0 && (
            <p className="break-words"><span className="text-slate-400">Concerns: </span>{m!.objections.join("; ")}</p>
          )}
          {m!.open_action && (
            <p className="break-words"><span className="text-slate-400">Waiting on: </span>{m!.open_action}</p>
          )}
          {m!.summary && <p className="break-words text-[11.5px] leading-relaxed text-slate-500">{m!.summary}</p>}
        </div>
      )}
    </div>
  )
}

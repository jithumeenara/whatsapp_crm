"use client"

/**
 * Lead page: how far along the customer is, by the AI's reading of their
 * chats (lead temperature, S5) — with the reason and the customer's own
 * words, so staff can see "why". Hidden while the setting is off or there
 * is no reading yet.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Gauge } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { StageReading, type StageReadingData } from "./stage-reading"

type Payload = { mode: "off" | "observe" | "act"; reading: StageReadingData | null }

export function LeadAiReadingCard({ leadId, refreshKey }: { leadId: string; refreshKey?: unknown }) {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setError(null)
    try {
      const res = await apiFetch(`/api/leads/${encodeURIComponent(leadId)}/ai-reading`, { cache: "no-store" })
      const body = (await res.json()) as Payload
      if (seq === loadSeq.current) setData(body)
    } catch (err) {
      console.error("[lead-ai-reading] load failed:", err)
      if (seq === loadSeq.current) setError(errorText(err, "Could not load the AI reading."))
    }
  }, [leadId])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  if (error) {
    return (
      <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
        <p className="text-[12px] text-rose-600" role="alert">{error}</p>
      </div>
    )
  }
  if (!data?.reading) return null

  return (
    <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
      <div className="mb-2 flex items-center gap-1.5">
        <Gauge className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">AI reading of the chat</h2>
      </div>
      <StageReading reading={data.reading} observe={data.mode === "observe"} />
    </div>
  )
}

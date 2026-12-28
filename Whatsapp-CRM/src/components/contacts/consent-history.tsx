"use client"

/**
 * Lead AI step 7c: when and how this person agreed to offers or stopped
 * them, newest first, on the contact page (GET /api/contacts/[id]/consent).
 * Read-only. Times are shown in the business's time zone.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { apiFetch, errorText } from "@/lib/api-fetch"

interface ConsentEvent { status: "opted_in" | "opted_out"; source: string; at: string; by: string | null }
interface ConsentHistoryResponse { timeZone?: string; firstContactAt?: string; events?: ConsentEvent[]; more?: boolean }

const SHOWN = 5

function howText(e: ConsentEvent): string {
  const stop = e.status === "opted_out"
  switch (e.source) {
    case "stop_keyword": return stop ? "Replied STOP" : "Replied START"
    case "meta_stop_button": return stop ? "WhatsApp stop button" : "WhatsApp resume button"
    case "staff": return `Changed by ${e.by ?? "a team member"}`
    case "merge": return `Carried over when two contacts were merged${e.by ? `, by ${e.by}` : ""}`
    case "api": return "Changed through an integration (API)"
    case "manual": return "Changed by hand"
    default: return e.source.replace(/[_-]+/g, " ")
  }
}

function when(iso: string, timeZone: string | undefined, withTime: boolean): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  try {
    return new Intl.DateTimeFormat("en-IN", { timeZone, day: "numeric", month: "short", year: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}) }).format(d)
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

export function ConsentHistory({ contactId, refreshKey }: { contactId: string; refreshKey: number }) {
  const [data, setData] = useState<ConsentHistoryResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch(`/api/contacts/${encodeURIComponent(contactId)}/consent`)
      const j = (await res.json()) as ConsentHistoryResponse
      if (seq !== loadSeq.current) return
      setData(j)
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error("[consent] history load failed", err)
      setError(errorText(err, "Could not load the consent history."))
    }
  }, [contactId])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only after its await; loadSeq keeps the newest
  useEffect(() => { void load() }, [load, refreshKey])

  const events = Array.isArray(data?.events) ? data.events : []
  const shown = all ? events : events.slice(0, SHOWN)
  return (
    <div className="mt-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Consent history</p>
      {error && <p role="alert" className="mt-1 text-[11px] text-rose-600">{error}</p>}
      {!error && !data && <p className="mt-1 text-[11.5px] text-slate-400">Loading…</p>}
      {!error && data && (
        <ul className="mt-1 space-y-1">
          {shown.map((e, i) => (
            <li key={`${e.at}-${i}`} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[11.5px] leading-snug">
              <span className={e.status === "opted_out" ? "font-semibold text-rose-700" : "font-semibold text-emerald-700"}>
                {e.status === "opted_out" ? "Stopped offers" : "Agreed to offers"}
              </span>
              <span className="min-w-0 break-words text-slate-600">{howText(e)}</span>
              <time dateTime={e.at} className="text-slate-400 tabular-nums">{when(e.at, data.timeZone, true)}</time>
            </li>
          ))}
          {events.length > SHOWN && (
            <li>
              <button type="button" onClick={() => setAll((v) => !v)} className="text-[11.5px] font-medium text-indigo-600 hover:underline">
                {all ? "Show fewer" : `Show all ${events.length}`}
              </button>
            </li>
          )}
          {data.firstContactAt && (
            <li className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[11.5px] leading-snug">
              <span className="font-semibold text-slate-600">Contact added</span>
              <time dateTime={data.firstContactAt} className="text-slate-400 tabular-nums">{when(data.firstContactAt, data.timeZone, false)}</time>
            </li>
          )}
          {events.length === 0 && <li className="text-[11.5px] text-slate-400">No changes yet.</li>}
          {all && data.more && <li className="text-[11px] text-slate-400">Showing the newest {events.length}.</li>}
        </ul>
      )}
    </div>
  )
}

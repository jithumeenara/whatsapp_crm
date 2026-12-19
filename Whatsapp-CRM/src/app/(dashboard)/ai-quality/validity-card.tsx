"use client"

/**
 * "Dates found in your knowledge": end dates written inside entries that have
 * no end date set ("offer valid till 31 March 2027"). Nothing is applied by
 * itself; an owner or admin presses "Use this date" (the entry then stops
 * being used after that day) or "Dismiss". Hidden for anyone who may not
 * review them (the routes answer 403).
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { CalendarClock, Loader2, RefreshCw } from "lucide-react"
import { apiFetch, ApiError, errorText } from "@/lib/api-fetch"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import { ErrorBanner } from "@/components/ui/error-banner"

interface PendingValidity {
  id: string
  item_id: string
  item_name: string
  evidence: string
  suggested_until: string
  passed: boolean
}

function formatUntil(iso: string, timeZone: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "long", year: "numeric" }
  try {
    return d.toLocaleDateString("en-IN", { ...opts, timeZone })
  } catch {
    return d.toLocaleDateString("en-IN", { ...opts, timeZone: "Asia/Kolkata" })
  }
}

export function ValidityCard({ onChanged }: { onChanged: () => void }) {
  const [items, setItems] = useState<PendingValidity[] | null>(null)
  const [zone, setZone] = useState("Asia/Kolkata")
  const [denied, setDenied] = useState(false)
  const [error, setError] = useState("")
  const [scanning, setScanning] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch("/api/ai-knowledge/validity-suggestions", { cache: "no-store" })
      const body = (await res.json()) as { suggestions?: PendingValidity[]; timezone?: string }
      if (seq !== loadSeq.current) return
      setItems(body.suggestions ?? [])
      if (body.timezone) setZone(body.timezone)
      setError("")
    } catch (err) {
      if (seq !== loadSeq.current) return
      if (err instanceof ApiError && err.status === 403) { setDenied(true); return }
      console.error("[ai-quality] validity suggestions failed:", err)
      setError(errorText(err, "Could not load the dates found."))
      setItems((cur) => cur ?? [])
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function scan() {
    if (scanning || busyId) return
    setScanning(true)
    setError("")
    try {
      const res = await apiFetch("/api/ai-knowledge/validity-suggestions/scan", { method: "POST" })
      const body = (await res.json()) as { scanned: number; created: number; unavailable?: boolean }
      toast.success(
        body.unavailable ? "This server needs its next update before dates can be found."
          : body.created === 0 ? `Looked at ${body.scanned} ${body.scanned === 1 ? "entry" : "entries"}. No new dates found.`
          : `${body.created} new ${body.created === 1 ? "date" : "dates"} to review.`,
      )
      await load()
    } catch (err) {
      console.error("[ai-quality] validity scan failed:", err)
      setError(errorText(err, "Could not scan the entries."))
    } finally {
      setScanning(false)
    }
  }

  async function decide(s: PendingValidity, action: "accept" | "dismiss") {
    if (busyId || scanning) return
    setBusyId(s.id)
    try {
      await apiFetch(`/api/ai-knowledge/validity-suggestions/${s.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      setItems((cur) => (cur ?? []).filter((x) => x.id !== s.id))
      toast.success(action === "accept" ? "End date saved" : "Dismissed")
      if (action === "accept") {
        // The entry's other dates are closed by the server; show what is left.
        void load()
        onChanged()
      }
    } catch (err) {
      console.error("[ai-quality] validity decision failed:", err)
      toast.error(errorText(err, "Could not save that."))
      if (err instanceof ApiError && err.status === 409) void load()
    } finally {
      setBusyId(null)
    }
  }

  if (denied) return null
  const locked = scanning || !!busyId

  return (
    <section className="mt-8" aria-labelledby="validity-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="validity-title" className="flex items-center gap-2 text-[16px] font-bold text-slate-900">
          <span aria-hidden="true" className="text-slate-400"><CalendarClock className="h-4 w-4" /></span>
          Dates found in your knowledge
        </h2>
        <span className="text-[12px] text-slate-500">Nothing changes until you choose</span>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Button variant="outline" className="min-h-9" onClick={scan} disabled={locked}>
          {scanning ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />} Scan again
        </Button>
        <span className="text-[12px] text-slate-500">Entries with no end date are checked for an offer or deadline written in the text.</span>
      </div>
      {error && <div className="mb-3"><ErrorBanner message={error} onRetry={() => void load()} /></div>}
      {items === null ? (
        <div className="flex items-center gap-2 text-[13px] text-slate-500" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…</div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white">
          <EmptyState icon={<CalendarClock />} title="No dates waiting for review" description="When an entry says an offer or deadline ends on a date, it will show up here." />
        </div>
      ) : (
        <ul className="space-y-3">
          {items.map((s) => (
            <li key={s.id} className="rounded-2xl border border-slate-100 bg-white p-4 shadow-[0_1px_4px_rgba(0,0,0,0.06)]">
              <p className="break-words text-[13.5px] font-semibold text-slate-800">{s.item_name}</p>
              <p className="mt-1 break-words text-[13px] italic text-slate-600">&ldquo;{s.evidence}&rdquo;</p>
              <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-slate-800">
                <span>Valid until <span className="font-semibold tabular-nums">{formatUntil(s.suggested_until, zone)}</span></span>
                {s.passed && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700 ring-1 ring-amber-500/20">Already passed</span>}
              </p>
              {s.passed && (
                <p className="mt-1 text-[12px] text-slate-500">If you use this date, the assistant stops using the entry straight away.</p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <Button className="min-h-9" onClick={() => void decide(s, "accept")} disabled={locked}>
                  {busyId === s.id && <Loader2 className="animate-spin" aria-hidden="true" />} Use this date
                </Button>
                <Button variant="ghost" className="min-h-9" onClick={() => void decide(s, "dismiss")} disabled={locked}>Dismiss</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

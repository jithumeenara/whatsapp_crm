"use client"

/**
 * References locked out of the public "find your confirmation" page after
 * too many wrong tries. Staff (owner / admin) can lift a lock for a real
 * customer who mistyped, instead of making them wait 24 hours.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2, Lock } from "lucide-react"
import { toast } from "sonner"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { useAuth } from "@/hooks/use-auth"

interface Locked {
  publicRef: string
  failures: number
  lockedUntil: string
}

function until(iso: string, timeZone: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  try {
    return d.toLocaleString("en-IN", { timeZone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true })
  } catch {
    return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true })
  }
}

export function LockedRefs({ tableId }: { tableId: string }) {
  const { accountRole, account } = useAuth()
  const allowed = accountRole === "owner" || accountRole === "admin"
  const zone = account?.timezone || "Asia/Kolkata"
  const [rows, setRows] = useState<Locked[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch(`/api/data-tables/${tableId}/lookup-locks`, { cache: "no-store" })
      const data = (await res.json().catch(() => null)) as { locked?: Locked[] } | null
      if (seq !== loadSeq.current) return
      setRows(Array.isArray(data?.locked) ? data.locked : [])
      setFailed(false)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error("[locked-refs] load failed:", err)
      setFailed(true)
    }
  }, [tableId])

  useEffect(() => {
    if (allowed) void load()
  }, [allowed, load])

  if (!allowed) return null

  async function unlock(ref: string) {
    if (busy) return
    setBusy(ref)
    try {
      await apiFetch(`/api/data-tables/${tableId}/lookup-locks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ref }),
      })
      setRows((r) => (r ?? []).filter((x) => x.publicRef !== ref))
      toast.success("Unlocked")
    } catch (err) {
      console.error("[locked-refs] unlock failed:", err)
      toast.error(errorText(err, "Could not unlock this reference. Try again."))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-center gap-1.5 text-[12px] font-medium text-slate-700">
        <Lock className="h-3.5 w-3.5 text-primary" aria-hidden="true" /> Locked references
      </p>
      <p className="text-[11.5px] leading-relaxed text-slate-400">
        A reference is locked for 24 hours after 10 wrong tries on the find-your-confirmation page. Unlock it once you are sure the person is who they say they are.
      </p>
      {failed ? (
        <p role="alert" className="text-[12px] text-red-600">
          Could not load locked references.{" "}
          <button type="button" onClick={() => void load()} className="font-medium underline">Try again</button>
        </p>
      ) : rows === null ? (
        <p className="flex items-center gap-1.5 text-[12px] text-slate-400"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-[12px] text-slate-400">No locked references</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((r) => (
            <li key={r.publicRef} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
              <span className="min-w-0">
                <span className="block break-all font-mono text-[12px] text-slate-800" translate="no">{r.publicRef}</span>
                <span className="block text-[11.5px] text-slate-400">Locked until {until(r.lockedUntil, zone)}</span>
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void unlock(r.publicRef)}
                aria-label={`Unlock ${r.publicRef}`}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              >
                {busy === r.publicRef && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Unlock
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

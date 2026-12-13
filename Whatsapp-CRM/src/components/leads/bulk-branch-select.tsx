"use client"

/**
 * "Set branch…" for the Leads bulk bar (supervisors and above). Hidden
 * when the business has no branch; if the branches cannot be loaded it
 * says so and offers Retry instead of pretending there are none.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { apiFetch } from "@/lib/api-fetch"

/** The toast after a bulk branch change: plain about what changed. */
export function bulkBranchMessage(data: { updated?: number; skipped?: number; unassigned?: number }, name: string | null): string {
  const n = data.updated ?? 0
  if (n === 0) return "No leads changed"
  const what = name === null ? `${n} ${n === 1 ? "lead now uses" : "leads now use"} ${n === 1 ? "its" : "their"} number's branch` : `${n} ${n === 1 ? "lead" : "leads"} set to ${name}`
  const none = data.unassigned ?? 0
  const tail = name === null && none > 0 ? (none === n ? `; ${none === 1 ? "it has" : "they have"} no number, so ${none === 1 ? "it is" : "they are"} Unassigned` : `; ${none} ${none === 1 ? "has" : "have"} no number, so ${none === 1 ? "it is" : "they are"} Unassigned`) : ""
  return data.skipped ? `${what}${tail} — ${data.skipped} skipped` : `${what}${tail}`
}

interface Branch { id: string; name: string; is_active: boolean }

export function BulkBranchSelect({ disabled, onPick }: { disabled?: boolean; onPick: (branchId: string | null, name: string) => void }) {
  const [branches, setBranches] = useState<Branch[] | null>(null)
  const [failed, setFailed] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const n = ++seq.current
    setFailed(false)
    try {
      const res = await apiFetch("/api/branches", { cache: "no-store" })
      const data = (await res.json()) as { branches?: Branch[] }
      if (n === seq.current) setBranches(Array.isArray(data.branches) ? data.branches.filter((b) => b.is_active) : [])
    } catch (err) {
      console.error("[leads] branches failed to load:", err)
      if (n === seq.current) setFailed(true)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  if (failed) {
    return (
      <span className="text-[11.5px] text-rose-700" role="alert">
        Branches did not load.{" "}
        <button type="button" className="font-semibold underline" onClick={() => void load()}>Retry</button>
      </span>
    )
  }
  if (!branches || branches.length === 0) return null
  return (
    <select
      aria-label="Set the branch of the selected leads"
      disabled={disabled}
      value=""
      onChange={(e) => {
        const v = e.target.value
        if (!v) return
        if (v === "__none") onPick(null, "")
        else onPick(v, branches.find((b) => b.id === v)?.name ?? "the branch")
      }}
      className="h-7 max-w-[11rem] rounded-md border border-indigo-200 bg-white px-1.5 text-[11.5px] text-slate-700"
    >
      <option value="">Set branch…</option>
      {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      <option value="__none">Use the number's branch</option>
    </select>
  )
}

"use client"

/**
 * A supervisor's own choice of branch for one lead. Hidden for anyone
 * below supervisor and for a business with no branch. "Follow the number"
 * puts it back to the branch of the WhatsApp number it came in on.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { hasMinRole } from "@/lib/auth/roles"
import { useAuth } from "@/hooks/use-auth"
import { BranchPicker, type BranchItem } from "@/components/settings/branches-card"

export function LeadBranch({ leadId }: { leadId: string }) {
  const { accountRole } = useAuth()
  const allowed = hasMinRole(accountRole ?? "viewer", "supervisor")
  const [branches, setBranches] = useState<BranchItem[] | null>(null)
  const [own, setOwn] = useState<string | null>(null)
  const [fromNumber, setFromNumber] = useState<string | null>(null)
  const [counted, setCounted] = useState<string | null>(null)
  const [hasNumber, setHasNumber] = useState(true)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const n = ++seq.current
    setFailed(false)
    try {
      const [b, l] = await Promise.all([
        apiFetch("/api/branches", { cache: "no-store" }).then((r) => r.json() as Promise<{ branches?: BranchItem[] }>),
        apiFetch(`/api/leads/${encodeURIComponent(leadId)}/branch`, { cache: "no-store" }).then((r) => r.json() as Promise<{ branch_id: string | null; number_branch_id: string | null; counted_branch_id: string | null; has_number?: boolean }>),
      ])
      if (n !== seq.current) return
      setBranches(b.branches ?? [])
      setOwn(l.branch_id ?? null)
      setFromNumber(l.number_branch_id ?? null)
      setCounted(l.counted_branch_id ?? null)
      setHasNumber(l.has_number !== false)
    } catch (err) {
      console.error("[lead-branch] load failed", err)
      if (n === seq.current) setFailed(true)
    }
  }, [leadId])

  useEffect(() => { if (allowed) void load() }, [allowed, load])

  async function pick(id: string | null) {
    if (busy) return
    setBusy(true)
    try {
      await apiFetch(`/api/leads/${encodeURIComponent(leadId)}/branch`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ branch_id: id }) })
      toast.success(id ? "Branch saved." : hasNumber ? "This lead now uses its number's branch." : "This lead is now Unassigned.")
      await load()
    } catch (err) {
      console.error("[lead-branch] save failed", err)
      toast.error(errorText(err, "Could not save the branch."))
    } finally {
      setBusy(false)
    }
  }

  if (allowed && failed) {
    return (
      <p className="rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700" role="alert">
        Could not load the branches.{" "}
        <button type="button" className="font-semibold underline" onClick={() => void load()}>Try again</button>
      </p>
    )
  }
  if (!allowed || !branches || branches.length === 0) return null
  const numberBranch = branches.find((b) => b.id === fromNumber && b.is_active)
  const ownBranch = branches.find((b) => b.id === own)
  const countedUnder = branches.find((b) => b.id === counted)
  return (
    <div className="space-y-1.5 rounded-2xl border border-slate-200 bg-white p-3">
      <BranchPicker label="Branch" value={own} branches={branches} disabled={busy} onPick={(id) => void pick(id)}
        emptyLabel={!hasNumber ? "Unassigned" : numberBranch ? `Use the number's branch (${numberBranch.name})` : "Use the number's branch"} />
      {ownBranch && !ownBranch.is_active && (
        <p className="text-[11.5px] text-amber-800">{ownBranch.name} is switched off; counted under {countedUnder?.name ?? "Unassigned"}.</p>
      )}
    </div>
  )
}

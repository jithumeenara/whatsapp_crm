"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { GitMerge, Loader2, UserRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useConfirm } from "@/hooks/use-confirm"
import { apiFetch, errorText } from "@/lib/api-fetch"

interface Match {
  id: string
  name: string | null
  phone: string | null
  reasons: string[]
  keep: string
}

/**
 * "This may be the same person" — on the contact panel and the lead page
 * (human-like AI plan 1b, item 2). A customer on Instagram, Messenger or
 * the website typed a number that is another contact's number. Staff check
 * (for example by phone) and can then join the two with Find duplicates'
 * own merge. Nothing joins on its own. Shows nothing when there is no match
 * or the person may not merge (agents and up).
 */
export function SamePersonHint({ contactId, onMerged }: { contactId: string | null; onMerged?: (keptId: string) => void }) {
  const [matches, setMatches] = useState<Match[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const confirm = useConfirm()
  // Only the newest lookup may write (the contact can change while one runs).
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setMatches([])
    if (!contactId) return
    try {
      const res = await apiFetch(`/api/contacts/${contactId}/same-person`)
      const data = (await res.json()) as { matches?: Match[] }
      if (seq === loadSeq.current) setMatches(Array.isArray(data.matches) ? data.matches.slice(0, 3) : [])
    } catch (err) {
      // Not something the person did: no message, just no hint.
      console.warn("[same-person] lookup failed:", err)
    }
  }, [contactId])

  useEffect(() => { void load() }, [load])

  async function join(m: Match) {
    if (!contactId || busy) return
    const keep = m.keep
    const mergeAway = keep === m.id ? contactId : m.id
    const label = m.name || m.phone || "the other contact"
    const ok = await confirm({
      title: "Join these two contacts?",
      description: `Only if you have checked they are the same person, for example by phone. Chats, leads, tags and history of both move to one contact (${keep === m.id ? label : "this one"}). This can't be undone from here.`,
      confirmLabel: "Join",
      // A join, not a delete: the warning icon, not the bin.
      variant: "default",
    })
    if (!ok) return
    setBusy(m.id)
    try {
      const res = await apiFetch("/api/contacts/duplicates/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ survivor_id: keep, merged_ids: [mergeAway] }),
      })
      const d = (await res.json()) as { merged?: number; failed?: Array<{ error: string }> }
      if (!d.merged) {
        toast.error(d.failed?.[0]?.error ?? "Could not join these contacts")
        return
      }
      toast.success("Joined into one contact")
      setMatches((ms) => ms.filter((x) => x.id !== m.id))
      onMerged?.(keep)
    } catch (err) {
      console.error("[same-person] join failed:", err)
      toast.error(errorText(err, "Could not join these contacts"))
    } finally {
      setBusy(null)
    }
  }

  if (matches.length === 0) return null

  return (
    <div role="status" className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
      {matches.map((m) => (
        <div key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-[13px] font-semibold text-amber-900">
                May be the same person as{" "}
                <span className="break-words">{m.name || m.phone || "another contact"}</span>
                {m.name && m.phone ? <span className="font-normal tabular-nums"> · {m.phone}</span> : null}
              </p>
              <p className="text-[12px] text-amber-800">
                {m.reasons.includes("Alternate number matches") ? "The number they typed matches." : m.reasons.join(", ")}{" "}
                Check with them before joining.
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void join(m)}
            disabled={busy !== null}
            className="h-9 shrink-0 border-amber-300 bg-white text-amber-900 hover:bg-amber-100"
          >
            {busy === m.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />}
            {busy === m.id ? "Joining…" : "Join"}
          </Button>
        </div>
      ))}
    </div>
  )
}

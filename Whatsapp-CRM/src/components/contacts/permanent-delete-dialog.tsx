"use client"

/**
 * Delete archived contacts for good: the contact, every conversation and
 * message, their leads, notes, follow-ups, tasks and deals.
 *
 * Owner, 2026-12-20: archived contacts could not be deleted. The server
 * has done this since the archive change (DELETE /api/contacts/[id]
 * ?permanent=1, owner only, one transaction, audited), but no screen ever
 * called it: "Delete" archives, and Archived offered only Restore.
 *
 * It cannot be undone, so the owner types DELETE first, and for one
 * contact the dialog shows what goes with it (delete-impact). Contacts are
 * deleted one after another, not all at once, so a long list does not
 * hold many row locks together; a failure stops nothing else and is
 * reported with the count that did go.
 */

import { useEffect, useRef, useState } from "react"
import { Loader2, Trash2 } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

interface Impact {
  conversations: number
  messages: number
  leads: number
  won_leads: number
  notes: number
  follow_ups: number
  tasks: number
  deals: number
  won_deals?: number
  /** People saved on this number (patients, family). */
  people?: number
  /** False when they messaged back after being archived (migration 146). */
  archived?: boolean
}

export interface PermanentDeleteResult {
  deleted: string[]
  failed: { id: string; reason: string }[]
}

/** Deletes each contact for good, one after another. Pure apart from the
 *  request function, so it can be tested without a screen. */
export async function deleteContactsForGood(
  ids: string[],
  request: (url: string, init: { method: string }) => Promise<unknown> = (url, init) => apiFetch(url, init),
): Promise<PermanentDeleteResult> {
  const result: PermanentDeleteResult = { deleted: [], failed: [] }
  for (const id of ids) {
    try {
      await request(`/api/contacts/${encodeURIComponent(id)}?permanent=1`, { method: "DELETE" })
      result.deleted.push(id)
    } catch (err) {
      console.error("[contacts] delete for good failed:", id, err)
      result.failed.push({ id, reason: errorText(err, "Could not delete") })
    }
  }
  return result
}

const CONFIRM_WORD = "DELETE"

export function PermanentDeleteDialog({ ids, label, onCancel, onFinished }: {
  ids: string[]
  /** The contact's name or phone when there is one; otherwise a count is shown. */
  label?: string
  onCancel: () => void
  onFinished: (result: PermanentDeleteResult) => void
}) {
  const single = ids.length === 1
  const [typed, setTyped] = useState("")
  const [working, setWorking] = useState(false)
  const [impact, setImpact] = useState<Impact | null>(null)
  const [impactFailed, setImpactFailed] = useState(false)
  // A second click or Enter before the state update lands.
  const busy = useRef(false)

  useEffect(() => {
    if (!single) return
    let cancelled = false
    apiFetch(`/api/contacts/${encodeURIComponent(ids[0])}/delete-impact`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setImpact(d as Impact) })
      .catch((err) => {
        console.error("[contacts] delete-impact failed:", err)
        if (!cancelled) setImpactFailed(true)
      })
    return () => { cancelled = true }
  }, [single, ids])

  const lines = impact
    ? ([
        [impact.conversations, "conversation", "conversations"],
        [impact.messages, "message", "messages"],
        [impact.leads, "lead", "leads"],
        [impact.notes, "note", "notes"],
        [impact.follow_ups, "follow-up", "follow-ups"],
        [impact.tasks, "task", "tasks"],
        [impact.deals, "deal", "deals"],
        [impact.people ?? 0, "person on this number", "people on this number"],
      ] as const).filter(([n]) => n > 0)
    : []

  // They messaged in since the list was loaded, so they are not archived any more.
  const activeAgain = single && impact?.archived === false
  const ready = typed.trim().toUpperCase() === CONFIRM_WORD && !working && !activeAgain
  const who = single ? (label || "this contact") : `${ids.length} contacts`

  async function run() {
    if (!ready || busy.current) return
    busy.current = true
    setWorking(true)
    try {
      onFinished(await deleteContactsForGood(ids))
    } finally {
      busy.current = false
      setWorking(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !working) onCancel() }}>
      <DialogContent showCloseButton={false} className="max-w-sm gap-0 overflow-hidden bg-white p-0 sm:max-w-sm">
        <div className="h-1.5 bg-gradient-to-r from-rose-600 to-rose-500" />
        <div className="p-6">
          <div className="mb-5 flex flex-col items-center gap-4 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-rose-100 bg-rose-50 shadow-sm">
              <Trash2 className="h-7 w-7 text-rose-600" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-[16px] font-bold text-slate-900">
                Delete for good?
              </DialogTitle>
              <DialogDescription className="mt-2 break-words text-[13px] leading-relaxed text-slate-500">
                <span className="font-semibold text-slate-700">{who}</span>, with their conversations,
                messages, leads, notes, follow-ups, tasks, deals and the people saved on the number, are
                removed. This cannot be undone.
              </DialogDescription>
            </div>
          </div>

          <p className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-600">
            <span className="font-semibold text-slate-700">Kept:</span> registrations and form entries, call
            logs, orders and payments. They stay, without the contact.
          </p>

          {activeAgain ? (
            <p role="alert" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-[12px] leading-relaxed text-amber-900">
              {who} messaged again and is active again, so is no longer archived. Close this and refresh the
              list; archive them first if they should still be deleted.
            </p>
          ) : single && (
            impactFailed ? (
              <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-[12px] leading-relaxed text-amber-900">
                Could not check what is attached to this contact. Everything attached is still removed.
              </p>
            ) : !impact ? (
              <div className="mb-4 flex justify-center py-2">
                <Loader2 className="h-4 w-4 animate-spin text-slate-300" aria-label="Checking what is attached" />
              </div>
            ) : lines.length > 0 ? (
              <div className="mb-4 rounded-xl border border-rose-100 bg-rose-50/60 px-3.5 py-3">
                <p className="text-[11.5px] font-semibold text-rose-800">Removed with this contact</p>
                <ul className="mt-1.5 space-y-0.5">
                  {lines.map(([n, one, many]) => (
                    <li key={many} className="text-[12px] text-slate-700">
                      <span className="font-semibold tabular-nums text-slate-900">{n}</span> {n === 1 ? one : many}
                    </li>
                  ))}
                </ul>
                {(impact.won_leads > 0 || (impact.won_deals ?? 0) > 0) && (
                  <p className="mt-2.5 rounded-lg bg-amber-50 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-900">
                    <span className="font-semibold">
                      {[
                        impact.won_leads > 0 ? `${impact.won_leads} won ${impact.won_leads === 1 ? "lead" : "leads"}` : "",
                        (impact.won_deals ?? 0) > 0 ? `${impact.won_deals} won ${impact.won_deals === 1 ? "deal" : "deals"}` : "",
                      ].filter(Boolean).join(" and ")}.
                    </span>{" "}
                    Sales and the pipeline value in Reports go down.
                  </p>
                )}
              </div>
            ) : (
              <p className="mb-4 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-[12px] text-slate-500">
                Nothing else is attached to this contact.
              </p>
            )
          )}

          {!single && (
            <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-[11.5px] leading-relaxed text-amber-900">
              Any won leads and deals among them are removed too, and sales in Reports go down.
            </p>
          )}

          {!activeAgain && (<>
          <label htmlFor="permanent-delete-confirm" className="block text-[12px] font-medium text-slate-700">
            Type <span className="font-mono font-semibold text-rose-700">{CONFIRM_WORD}</span> to confirm
          </label>
          <input
            id="permanent-delete-confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void run() }}
            autoFocus
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            disabled={working}
            className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 px-3 text-[14px] text-slate-900 outline-none focus-visible:border-rose-400 focus-visible:ring-2 focus-visible:ring-rose-200 disabled:opacity-60"
          />
          </>)}

          <div className="mt-5 flex gap-3">
            <button
              type="button"
              onClick={onCancel}
              disabled={working}
              className="flex-1 rounded-xl border border-slate-200 bg-white py-2.5 text-[13px] font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void run()}
              disabled={!ready}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-rose-600 py-2.5 text-[13px] font-semibold text-white shadow-sm transition-colors hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {working
                ? <><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Deleting…</>
                : <><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Delete for good</>}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

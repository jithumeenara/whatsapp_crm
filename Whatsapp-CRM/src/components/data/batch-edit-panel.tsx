"use client"

/**
 * One group of a public form, seen together and edited together.
 *
 * Shows the people who were sent in one submission and the answers that
 * were asked once for all of them (programme, month, status…). Changing
 * one of those applies to every person in the group in one action. What
 * was asked per person, ID numbers and bank details are never shown here.
 */

import { useEffect, useMemo, useState } from "react"
import { Loader2, Users } from "lucide-react"
import { toast } from "sonner"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { SidePanel, PanelSection } from "@/components/data/side-panel"
import { getSelectItems, type DataField } from "@/lib/data-store/types"
import { pickTitleField } from "@/lib/data-store/table-view"

interface BatchRow {
  id: string
  batch_index: number | null
  data: Record<string, unknown>
}
interface EditableField {
  field_key: string
  label: string
  field_type: string
}

const INPUT = "h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-[13px] text-slate-800 outline-none transition focus:border-primary/50 focus:ring-2 focus:ring-primary/15"

function text(v: unknown): string {
  if (v === null || v === undefined) return ""
  return Array.isArray(v) ? v.join(", ") : String(v)
}

export function BatchEditPanel({ tableId, batchId, fields, onClose, onSaved }: {
  tableId: string
  batchId: string
  fields: DataField[]
  onClose: () => void
  /** The table behind the panel reloads itself. */
  onSaved: () => void
}) {
  const [rows, setRows] = useState<BatchRow[] | null>(null)
  const [editable, setEditable] = useState<EditableField[]>([])
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [loadError, setLoadError] = useState("")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await apiFetch(`/api/data-tables/${tableId}/batches/${batchId}`)
        const body = (await res.json()) as { records?: BatchRow[]; editable?: EditableField[] }
        if (cancelled) return
        setRows(body.records ?? [])
        setEditable(body.editable ?? [])
      } catch (err) {
        console.error("[batch-edit] load failed", err)
        if (!cancelled) setLoadError(errorText(err, "Could not load this group."))
      }
    })()
    return () => { cancelled = true }
  }, [tableId, batchId])

  const byKey = useMemo(() => new Map(fields.map((f) => [f.field_key, f])), [fields])
  const titleField = useMemo(() => pickTitleField(fields.filter((f) => f.field_type === "text" || f.field_type === "textarea")), [fields])

  /** What every person has, or null when they differ. */
  function shared(key: string): string | null {
    const list = (rows ?? []).map((r) => text(r.data?.[key]))
    return list.length > 0 && list.every((v) => v === list[0]) ? list[0] : null
  }

  async function save() {
    if (saving || Object.keys(draft).length === 0) return
    setSaving(true)
    try {
      const res = await apiFetch(`/api/data-tables/${tableId}/batches/${batchId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ values: draft }),
      })
      const body = (await res.json()) as { updated?: number; records?: BatchRow[] }
      setRows(body.records ?? [])
      setDraft({})
      toast.success(`Changed for ${body.updated ?? 0} ${body.updated === 1 ? "person" : "people"}`)
      onSaved()
    } catch (err) {
      console.error("[batch-edit] save failed", err)
      toast.error(errorText(err, "Could not save the change."))
    } finally {
      setSaving(false)
    }
  }

  const shown = [...editable]
  // A status question first: it is what staff change most.
  shown.sort((a, b) => Number(/status/i.test(b.field_key)) - Number(/status/i.test(a.field_key)))

  return (
    <SidePanel
      title="This group"
      subtitle={rows ? `${rows.length} ${rows.length === 1 ? "person" : "people"} sent together` : undefined}
      icon={<Users className="h-4.5 w-4.5" />}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="h-9 rounded-lg px-3 text-[13px] font-medium text-slate-600 hover:bg-slate-100">Close</button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || Object.keys(draft).length === 0 || !rows?.length}
            className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            {rows ? `Apply to all ${rows.length}` : "Apply to all"}
          </button>
        </div>
      }
    >
      {loadError ? (
        <p role="alert" className="text-[13px] text-rose-700">{loadError}</p>
      ) : !rows ? (
        <p className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-[13px] text-slate-500">This group has no people in this table.</p>
      ) : (
        <div className="flex flex-col gap-4">
          <PanelSection title="People in this group">
            <ul className="divide-y divide-slate-100">
              {rows.map((r, i) => (
                <li key={r.id} className="flex items-center gap-2 py-1.5 text-[13px] text-slate-700">
                  <span className="w-6 shrink-0 text-right text-[12px] tabular-nums text-slate-400">{r.batch_index ?? i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{(titleField && text(r.data?.[titleField.field_key])) || "—"}</span>
                </li>
              ))}
            </ul>
          </PanelSection>

          <PanelSection title="Change for everyone" hint="These were asked once on the form. A change here applies to every person above.">
            {shown.length === 0 ? (
              <p className="text-[12.5px] text-slate-500">Nothing here can be changed for the whole group.</p>
            ) : shown.map((e) => {
              const field = byKey.get(e.field_key)
              const common = shared(e.field_key)
              const value = e.field_key in draft ? draft[e.field_key] : common ?? ""
              const set = (v: string) => setDraft((d) => ({ ...d, [e.field_key]: v }))
              const items = field ? getSelectItems(field.options as never) : []
              const id = `batch-${e.field_key}`
              return (
                <div key={e.field_key} className="space-y-1">
                  <label htmlFor={id} className="text-[12px] font-medium text-slate-600">{e.label}</label>
                  {e.field_type === "select" || e.field_type === "radio" ? (
                    items.length === 0 ? (
                      <input id={id} value={value} disabled className={INPUT} title="The choices come from another table and cannot be changed for a whole group." />
                    ) : (
                      <select id={id} value={value} onChange={(ev) => set(ev.target.value)} className={INPUT}>
                        {common === null && !(e.field_key in draft) && <option value="">Different for some people</option>}
                        {value === "" && common !== null && <option value="">Not set</option>}
                        {value !== "" && !items.some((o) => o.value === value) && <option value={value} disabled>{value} (current)</option>}
                        {items.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    )
                  ) : e.field_type === "boolean" ? (
                    <select id={id} value={value} onChange={(ev) => set(ev.target.value)} className={INPUT}>
                      {common === null && !(e.field_key in draft) && <option value="">Different for some people</option>}
                      {value === "" && common !== null && <option value="">Not set</option>}
                      <option value="true">Yes</option>
                      <option value="false">No</option>
                    </select>
                  ) : (
                    <input
                      id={id}
                      type={e.field_type === "number" ? "number" : "text"}
                      inputMode={e.field_type === "number" ? "decimal" : undefined}
                      value={value}
                      autoComplete="off"
                      onChange={(ev) => set(ev.target.value)}
                      placeholder={common === null ? "Different for some people" : ""}
                      className={INPUT}
                    />
                  )}
                </div>
              )
            })}
          </PanelSection>
        </div>
      )}
    </SidePanel>
  )
}

'use client'

/**
 * "Questions for you": what the Lead AI agent is waiting on, with the same
 * buttons Telegram and WhatsApp show. Owners and admins see every open
 * question; a supervisor only the ones escalated to supervisors; anyone else
 * gets nothing (the screen then renders nothing). Every press is locked
 * while the server works, the list reloads from the server after each answer
 * (the person who answers first wins, and the others are told who did).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Check, ChevronDown, HelpCircle, Loader2, Send } from 'lucide-react'
import { ApiError, apiFetch, errorText } from '@/lib/api-fetch'
import { everyWhileVisible } from '@/lib/visible-interval'

export interface DecisionItem {
  id: string
  kind: string
  status: string
  level: string
  urgent: boolean
  headline: string
  fields: Array<{ label: string; value: string }>
  options: Array<{ key: string; label: string; recommended?: boolean; why?: string }>
  customer_question: string | null
  pending_reply: string | null
  pending_v: number | null
  lead_id: string | null
  can_answer: boolean
}

const MAX_REPLY = 1000
const isSnooze = (k: string) => k === 'snooze_30' || k === 'snooze_60'

export function OpenDecisions({ leadId, title = 'Questions for you', wrap = true }: { leadId?: string; title?: string; wrap?: boolean }) {
  const [items, setItems] = useState<DecisionItem[]>([])
  const [error, setError] = useState<string | null>(null)
  // Closed at first (owner, 2026-12-27): the list can be long; the header shows how many.
  const [open, setOpen] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch(`/api/lead-agent/decisions${leadId ? `?lead_id=${encodeURIComponent(leadId)}` : ''}`)
      const j = (await res.json()) as { items?: DecisionItem[] }
      if (seq !== loadSeq.current) return
      setItems(Array.isArray(j.items) ? j.items : [])
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      // Agents and viewers are not asked these questions: no access is not an error to show.
      if (err instanceof ApiError && err.status === 403) { setItems([]); setError(null); return }
      console.error('[lead-agent] decisions load failed', err)
      setError(errorText(err, 'Could not load the questions from the Lead AI agent.'))
    }
  }, [leadId])

  useEffect(() => {
    void load()
    return everyWhileVisible(() => void load(), 30_000)
  }, [load])

  if (items.length === 0 && !error) return null
  const body = (
    <>
      {error && <p role="alert" className="text-[12px] text-rose-600">{error}</p>}
      <ul className="space-y-2">
        {items.map((d) => <DecisionRow key={d.id} item={d} onChanged={() => void load()} />)}
      </ul>
    </>
  )
  if (!wrap) return body
  const id = `open-decisions-${leadId ?? 'all'}`
  const urgent = items.filter((d) => d.urgent).length
  return (
    <section aria-labelledby={id} className="rounded-2xl border border-amber-200 bg-amber-50/40 p-3">
      <h3 id={id} className="text-[13px] font-semibold text-slate-800">
        <button
          type="button" aria-expanded={open} aria-controls={`${id}-list`} onClick={() => setOpen((v) => !v)}
          className="flex min-h-[36px] w-full items-center gap-1.5 rounded-lg text-left hover:text-amber-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
        >
          <HelpCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {title} ({items.length})
            {urgent > 0 && <span className="ml-1.5 rounded-full bg-rose-100 px-1.5 py-0.5 text-[11px] font-semibold text-rose-700">{urgent} urgent</span>}
          </span>
          <span className="shrink-0 text-[12px] font-semibold text-amber-700">{open ? 'Hide' : 'Show'}</span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-amber-700 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      </h3>
      {error && <p role="alert" className="mt-1 text-[12px] text-rose-600">{error}</p>}
      {/* Height animates from 0 to the list's own size; closed rows are inert, so Tab skips their buttons. */}
      <div id={`${id}-list`} inert={!open} className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
        <div className="min-h-0 overflow-hidden">
          <ul className="space-y-2 pt-2">
            {items.map((d) => <DecisionRow key={d.id} item={d} onChanged={() => void load()} />)}
          </ul>
        </div>
      </div>
    </section>
  )
}

function DecisionRow({ item, onChanged }: { item: DecisionItem; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [replying, setReplying] = useState(false)
  const [text, setText] = useState('')

  async function post(body: Record<string, unknown>, key: string) {
    if (busy) return
    setBusy(key)
    try {
      const res = await apiFetch(`/api/lead-agent/decisions/${item.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = (await res.json().catch(() => ({}))) as { message?: string }
      toast.success(j.message || 'Done.')
      if (body.text !== undefined) { setReplying(false); setText('') }
    } catch (err) {
      console.error('[lead-agent] decision failed', err)
      toast.error(errorText(err, 'That did not work. Nothing was changed.'))
    } finally {
      setBusy(null)
      onChanged()
    }
  }

  const confirming = item.pending_reply !== null
  const primary = item.options.filter((o) => !isSnooze(o.key))
  const snoozes = item.options.filter((o) => isSnooze(o.key))
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-3">
      <p className="text-[13px] font-semibold text-slate-800">{item.headline}</p>
      {item.level === 'supervisor' && <p className="mt-0.5 text-[11px] font-medium text-amber-700">Nobody answered the owner, so it came to supervisors.</p>}
      <dl className="mt-1 space-y-0.5 text-[12px] text-slate-500">
        {item.fields.map((f) => (
          <div key={`${f.label}-${f.value}`} className="flex gap-1.5"><dt className="shrink-0 font-medium text-slate-600">{f.label}:</dt><dd className="min-w-0 break-words">{f.value}</dd></div>
        ))}
      </dl>
      {item.customer_question && <p className="mt-1.5 rounded-lg bg-slate-50 p-2 text-[12px] text-slate-700">Customer asked: {item.customer_question}</p>}
      {confirming && (
        <div className="mt-2">
          <p className="text-[12px] font-medium text-slate-700">Send this to the customer? “Send + save to knowledge” also adds it to the knowledge review list, where your team approves it before the AI uses it.</p>
          <p className="mt-1 whitespace-pre-wrap rounded-lg bg-indigo-50 p-2 text-[13px] text-slate-700">{item.pending_reply}</p>
        </div>
      )}
      {!item.can_answer ? (
        <p className="mt-2 text-[12px] text-slate-500">Waiting for an owner or admin to answer.</p>
      ) : (
        <>
          {replying && !confirming && (
            <div className="mt-2">
              <textarea
                value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={MAX_REPLY} aria-label="Your answer to the customer's question"
                placeholder="Type your answer. You will see it again before anything is sent."
                className="w-full rounded-lg border border-slate-200 p-2 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
              />
              <div className="mt-1.5 flex flex-wrap gap-2">
                <button type="button" disabled={!!busy || !text.trim()} onClick={() => void post({ text }, 'text')} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
                  {busy === 'text' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Send className="h-3.5 w-3.5" aria-hidden="true" />} Preview answer
                </button>
                <button type="button" disabled={!!busy} onClick={() => { setReplying(false); setText('') }} className="h-9 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">Cancel</button>
              </div>
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {primary.map((o) => {
              const loud = o.recommended || o.key === 'send_reply'
              return (
                <button
                  key={o.key} type="button" disabled={!!busy}
                  title={o.why}
                  onClick={() => (o.key === 'reply_now' ? setReplying(true) : void post({ option: o.key, ...(item.pending_v ? { pending_v: item.pending_v } : {}) }, o.key))}
                  className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 text-[12px] font-semibold disabled:opacity-60 ${loud ? 'bg-primary text-white hover:bg-primary/90' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'}`}
                >
                  {busy === o.key ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : o.recommended || o.key === 'send_reply' ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                  {o.recommended ? `⭐ ${o.label}` : o.label}
                </button>
              )
            })}
          </div>
          {item.options.find((o) => o.recommended)?.why && <p className="mt-1 text-[11px] text-slate-500">Suggested: {item.options.find((o) => o.recommended)?.why}</p>}
          {snoozes.length > 0 && !confirming && (
            <div className="mt-1.5 flex flex-wrap gap-3">
              {snoozes.map((o) => (
                <button key={o.key} type="button" disabled={!!busy} onClick={() => void post({ option: o.key }, o.key)} className="min-h-8 text-[11px] font-medium text-slate-500 underline-offset-2 hover:text-slate-700 hover:underline disabled:opacity-60">
                  {o.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </li>
  )
}

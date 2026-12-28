'use client'

/**
 * The Lead AI agent on one lead: what it recommends, why, and any message
 * draft waiting for approval. Renders nothing while the agent is off.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Bot, Check, IndianRupee, Loader2, X } from 'lucide-react'
import { apiFetch, ApiError, errorText } from '@/lib/api-fetch'
import { everyWhileVisible } from '@/lib/visible-interval'
import { OpenDecisions } from './open-decisions'

export interface AgentItem {
  id: string
  lead_id: string | null
  lead_title: string | null
  action: string
  status: string
  reason: string
  text: string | null
  score: string | null
  step: string | null
  held: string | null
  /** 'template' = outside 24 hours: the approved template is sent exactly as shown. */
  kind: string | null
  template: string | null
  /** Step 6c: written in the style of replies that won this many sales here. */
  style_won?: number | null
  /** Step 7a: a win-back for a lost lead; the reason it was lost for (may be empty). */
  win_back?: string | null
  /** Step 7d-1: the message lists free times from the business's Google Calendar. */
  booking_times?: boolean
  /** Step 7d-1: a reply to a customer waiting to book (always needs a person's approval). */
  booking_reply?: boolean
  /** Step 7d-2: a payment link to check and send; the amount came from the catalog or the knowledge base. */
  payment?: { amount: number | null; description: string; source: 'catalog' | 'knowledge' | null; source_label: string; source_line?: string; paid?: boolean }
  created_at: string
}

const STEP_TEXT: Record<string, string> = {
  assign: 'Assign this lead to someone',
  follow_up: 'Set a follow-up',
  nudge: 'Nudge the owner',
  qualify: 'Rate this lead',
  draft_message: 'Send a short follow-up message',
}
const ACTION_TEXT: Record<string, string> = {
  qualify: 'Rated', assign: 'Assigned', follow_up: 'Follow-up set', nudge: 'Owner nudged', draft_message: 'Message drafted', send_message: 'Message sent', next_action: 'Recommended',
}

/** A past item's label. Step 7a: a win-back says what became of it, not "Message drafted". */
function doneLabel(i: AgentItem): string {
  if (i.action === 'mark_won') return i.status === 'rejected' ? 'Payment received (not marked won)' : i.status === 'done' ? 'Payment received (lead won)' : 'Payment received'
  if (i.action === 'payment_link') return i.status === 'sent' ? (i.payment?.paid ? 'Payment link paid' : 'Payment link sent') : i.status === 'approved' ? 'Payment link: sending was not confirmed, check the chat before sending another' : i.status === 'rejected' ? 'Payment link rejected' : 'Payment link not sent'
  if (typeof i.win_back === 'string') return i.status === 'sent' ? 'Win-back sent' : i.status === 'rejected' ? 'Win-back rejected' : 'Win-back not sent'
  return ACTION_TEXT[i.action] ?? i.action
}

/** One proposal with its buttons. Used on the lead page and in the drafts list. */
const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`

/** Step 7d-2: a payment link the agent suggested. Staff check the amount (and may change it) before it is sent. */
function PaymentItemRow({ item, onChanged, showLead }: { item: AgentItem; onChanged: () => void; showLead?: boolean }) {
  const p = item.payment
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [amount, setAmount] = useState(p?.amount != null ? String(p.amount) : '')
  const isDraft = item.status === 'draft'
  const cleaned = amount.replace(/[,\s]/g, '')
  const typed = Number(cleaned)
  // The same rule as the server: above zero, two decimals at most, up to ₹1 crore.
  const amountOk = /^\d+(\.\d{1,2})?$/.test(cleaned) && typed > 0 && typed <= 10_000_000

  async function decide(decision: 'approve' | 'reject') {
    if (busy) return
    setBusy(true)
    try {
      await apiFetch(`/api/lead-agent/actions/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(decision === 'approve' ? { decision, kind: 'payment', ...(editing ? { amount: typed } : {}) } : { decision }),
      })
      toast.success(decision === 'approve' ? 'Payment link sent.' : 'Dismissed.')
      onChanged()
    } catch (err) {
      console.error('[lead-agent] payment decision failed', err)
      toast.error(errorText(err, 'That did not work. Check the chat before trying again.'))
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="rounded-xl border border-slate-200 p-3">
      {showLead && item.lead_title && <p className="mb-1 truncate text-[12px] font-semibold text-slate-700">{item.lead_title}</p>}
      <p className="text-[12px] font-semibold text-slate-800">{isDraft ? 'Send a payment link' : doneLabel(item)}</p>
      <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">Why: {item.reason}</p>
      {isDraft && (
        <div className="mt-2 rounded-lg bg-slate-50 p-2">
          {editing ? (
            <label className="block text-[12px] font-medium text-slate-700">
              Amount (₹)
              <input
                type="text" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} maxLength={12}
                aria-invalid={!amountOk} aria-describedby={amountOk ? undefined : `pay-err-${item.id}`}
                className="mt-1 block h-9 w-full rounded-lg border border-slate-200 bg-white px-2 text-[13px] tabular-nums text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
              />
              {!amountOk && <span id={`pay-err-${item.id}`} className="mt-1 block text-[11px] text-red-600">Enter an amount above zero, up to ₹1,00,00,000, with at most two decimals.</span>}
            </label>
          ) : (
            <p className="flex items-center gap-1 text-[14px] font-semibold tabular-nums text-slate-800">
              <IndianRupee className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{p?.amount != null ? rupees(p.amount).slice(1) : '—'}</span>
            </p>
          )}
          {p?.description ? <p className="mt-1 break-words text-[12px] text-slate-600">For: {p.description}</p> : null}
          <p className="mt-1 break-words text-[11px] text-slate-500">
            Amount from {p?.source === 'catalog' ? 'your catalog' : 'your knowledge base'}{p?.source_label ? `: “${p.source_label}”` : ''}. Check it before sending.
          </p>
          {p?.source_line ? <p className="mt-1 break-words rounded bg-white px-1.5 py-1 text-[11px] text-slate-600">Read from: {p.source_line}</p> : null}
        </div>
      )}
      {isDraft && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" disabled={busy || (editing ? !amountOk : p?.amount == null)} onClick={() => void decide('approve')} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />} Send payment link
          </button>
          {!editing && <button type="button" disabled={busy} onClick={() => setEditing(true)} className="h-8 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">Change amount</button>}
          <button type="button" disabled={busy} onClick={() => void decide('reject')} className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">
            <X className="h-3.5 w-3.5" aria-hidden="true" /> Reject
          </button>
        </div>
      )}
    </li>
  )
}

/**
 * Step 7d-3: the customer paid a link from this card. "Mark won" wins the lead through the lead page's own
 * route (as the close dialog does), then closes the suggestion. Never done automatically.
 */
function MarkWonRow({ item, onChanged, onLeadChanged }: { item: AgentItem; onChanged: () => void; onLeadChanged?: () => void }) {
  const [busy, setBusy] = useState(false)
  async function markWon() {
    if (busy || !item.lead_id) return
    setBusy(true)
    const apply = () => apiFetch(`/api/lead-agent/actions/${item.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'apply' }) })
    let leadWon = false
    try {
      // Already won another way: only the suggestion is closed, and the win keeps its own date.
      try {
        await apply()
        toast.success('This lead was already won.')
        return
      } catch (err) {
        // Only 'not won yet' (412) leads on to winning it; 'already handled' or 'agent off' (409) is shown as it is.
        if (!(err instanceof ApiError && err.status === 412)) throw err
      }
      await apiFetch(`/api/leads/${encodeURIComponent(item.lead_id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'closed', converted_at: new Date().toISOString() }),
      })
      leadWon = true
      onLeadChanged?.()
      await apply()
      toast.success('Lead marked won.')
    } catch (err) {
      console.error('[lead-agent] mark won failed', err)
      toast.error(leadWon
        ? 'The lead is marked won, but this suggestion could not be closed. It will clear on the next refresh.'
        : errorText(err, 'Could not mark the lead won. Refresh and check the lead before trying again.'))
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  async function notNow() {
    if (busy) return
    setBusy(true)
    try {
      await apiFetch(`/api/lead-agent/actions/${item.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'reject' }) })
      toast.success('Dismissed.')
    } catch (err) {
      console.error('[lead-agent] dismiss failed', err)
      toast.error(errorText(err, 'That did not work. Nothing was changed.'))
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  return (
    <li className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3">
      <p className="text-[12px] font-semibold text-slate-800">Payment received: mark this lead won?</p>
      <p className="mt-0.5 break-words text-[12px] leading-relaxed text-slate-600">{item.reason}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void markWon()} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />} Mark won
        </button>
        <button type="button" disabled={busy} onClick={() => void notNow()} className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">
          <X className="h-3.5 w-3.5" aria-hidden="true" /> Not now
        </button>
      </div>
    </li>
  )
}

export function AgentItemRow({ item, onChanged, showLead, onLeadChanged }: { item: AgentItem; onChanged: () => void; showLead?: boolean; onLeadChanged?: () => void }) {
  if (item.action === 'mark_won') return item.status === 'suggested' ? <MarkWonRow item={item} onChanged={onChanged} onLeadChanged={onLeadChanged} /> : null
  if (item.action === 'payment_link') return <PaymentItemRow item={item} onChanged={onChanged} showLead={showLead} />
  return <MessageItemRow item={item} onChanged={onChanged} showLead={showLead} />
}

function MessageItemRow({ item, onChanged, showLead }: { item: AgentItem; onChanged: () => void; showLead?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(item.text ?? '')

  async function decide(decision: 'approve' | 'reject' | 'apply') {
    if (busy) return
    setBusy(true)
    try {
      const res = await apiFetch(`/api/lead-agent/actions/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, ...(decision === 'approve' && editing && item.kind !== 'template' ? { text } : {}) }),
      })
      const j = (await res.json().catch(() => ({}))) as { done?: string }
      toast.success(decision === 'approve' ? 'Message sent.' : decision === 'reject' ? 'Dismissed.' : j.done ?? 'Done.')
      onChanged()
    } catch (err) {
      console.error('[lead-agent] decision failed', err)
      toast.error(errorText(err, 'That did not work. Nothing was changed.'))
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  const isDraft = item.action === 'draft_message' && item.status === 'draft'
  const isTemplate = item.kind === 'template'
  const canApply = item.status === 'suggested' && (item.action === 'qualify' || (item.action === 'next_action' && ['assign', 'follow_up', 'nudge'].includes(item.step ?? '')))
  return (
    <li className="rounded-xl border border-slate-200 p-3">
      {showLead && item.lead_title && <p className="mb-1 truncate text-[12px] font-semibold text-slate-700">{item.lead_title}</p>}
      <p className="text-[12px] font-semibold text-slate-800">
        {item.action === 'next_action' ? STEP_TEXT[item.step ?? ''] ?? 'Next step' : item.action === 'qualify' && item.score ? `Rate this lead ${item.score}` : item.booking_reply && isDraft ? 'Reply with free times' : ACTION_TEXT[item.action] ?? item.action}
      </p>
      <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">Why: {item.reason}</p>
      {isDraft && (
        <div className="mt-2">
          {isTemplate && (
            <p className="mb-1 text-[12px] font-medium text-slate-700">
              Outside 24 hours — the approved template &ldquo;{item.template ?? 'follow-up'}&rdquo; will be sent
            </p>
          )}
          {editing && !isTemplate ? (
            <textarea
              value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={1000} aria-label="Edit the message"
              className="w-full rounded-lg border border-slate-200 p-2 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
            />
          ) : (
            <p className="whitespace-pre-wrap rounded-lg bg-slate-50 p-2 text-[13px] text-slate-700">{item.text}</p>
          )}
          {typeof item.win_back === 'string' ? <p className="mt-1 text-[11px] text-slate-500">Win-back offer for a lost lead{item.win_back ? ` (lost for: ${item.win_back})` : ''}.</p> : null}
          {item.booking_times ? <p className="mt-1 text-[11px] text-slate-500">The times are free slots from your Google Calendar. When the customer picks one, book it in the calendar (the AI assistant does this if it is answering the chat).</p> : null}
          {!isTemplate && item.style_won ? <p className="mt-1 text-[11px] text-slate-500">Written in the style of replies that won {item.style_won} sales here.</p> : null}
          {item.held && <p className="mt-1 text-[11px] text-amber-600">Kept for your approval: {item.reason}</p>}
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {isDraft && (
          <>
            <button type="button" disabled={busy || (editing && !isTemplate && !text.trim())} onClick={() => void decide('approve')} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />} {editing && !isTemplate ? 'Send edited' : 'Approve and send'}
            </button>
            {!editing && !isTemplate && <button type="button" disabled={busy} onClick={() => setEditing(true)} className="h-8 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">Edit</button>}
          </>
        )}
        {canApply && (
          <button type="button" disabled={busy} onClick={() => void decide('apply')} className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} Apply
          </button>
        )}
        {(isDraft || canApply) && (
          <button type="button" disabled={busy} onClick={() => void decide('reject')} className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">
            <X className="h-3.5 w-3.5" aria-hidden="true" /> {isDraft ? 'Reject' : 'Dismiss'}
          </button>
        )}
      </div>
    </li>
  )
}

export function LeadAgentCard({ leadId, onLeadChanged }: { leadId: string; /** Step 7d-3: the lead itself changed (marked won); the page reloads it. */ onLeadChanged?: () => void }) {
  const [mode, setMode] = useState<string>('off')
  const [items, setItems] = useState<AgentItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [fake, setFake] = useState<string[] | null>(null)
  const [clearing, setClearing] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch(`/api/lead-agent/actions?lead_id=${encodeURIComponent(leadId)}`)
      const j = (await res.json()) as { mode: string; items: AgentItem[]; fake?: unknown }
      if (seq !== loadSeq.current) return
      setMode(typeof j.mode === 'string' ? j.mode : 'off')
      setItems(Array.isArray(j.items) ? j.items : [])
      setFake(Array.isArray(j.fake) ? j.fake.filter((r): r is string => typeof r === 'string') : null)
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-agent] card load failed', err)
      setError(errorText(err, 'Could not load the agent’s notes for this lead.'))
    }
  }, [leadId])

  useEffect(() => {
    void load()
    return everyWhileVisible(() => void load(), 60_000)
  }, [load])

  // Step 7b: a person says the lead is real; Lead AI works it again.
  async function notFake() {
    if (clearing) return
    setClearing(true)
    try {
      await apiFetch(`/api/lead-agent/fake/${encodeURIComponent(leadId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'not_fake' }) })
      toast.success('Marked as real. Lead AI will work this lead again.')
      await load()
    } catch (err) {
      console.error('[lead-agent] not-fake failed', err)
      toast.error(errorText(err, 'Could not save. Try again.'))
    } finally {
      setClearing(false)
    }
  }

  if (mode === 'off' && !error) return null
  const open = items.filter((i) => i.status === 'suggested' || i.status === 'draft')
  const done = items.filter((i) => i.status !== 'suggested' && i.status !== 'draft').slice(0, 5)
  return (
    <section aria-labelledby="lead-agent-card-title" className="rounded-2xl border border-indigo-100 bg-indigo-50/30 p-3">
      <h3 id="lead-agent-card-title" className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
        <Bot className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Lead AI agent
      </h3>
      {error && <p role="alert" className="mt-1 text-[12px] text-rose-600">{error}</p>}
      {fake && fake.length > 0 && (
        <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-2.5">
          <p className="text-[12px] font-semibold text-amber-800">May be fake</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11.5px] text-amber-800">{fake.map((r) => <li key={r} className="break-words">{r}</li>)}</ul>
          <p className="mt-1 text-[11.5px] text-amber-700">Lead AI does not assign or follow up this lead until someone checks it.</p>
          <button type="button" onClick={() => void notFake()} disabled={clearing} className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3 text-[12px] font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-60">
            {clearing && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} Not fake
          </button>
        </div>
      )}
      {open.length === 0 && !error && <p className="mt-1 text-[12px] text-slate-500">Nothing needs doing on this lead right now.</p>}
      {open.length > 0 && <ul className="mt-2 space-y-2">{open.map((i) => <AgentItemRow key={i.id} item={i} onChanged={() => void load()} onLeadChanged={onLeadChanged} />)}</ul>}
      <div className="mt-2 empty:hidden"><OpenDecisions leadId={leadId} wrap={false} /></div>
      {done.length > 0 && (
        <ul className="mt-2 space-y-1 text-[11.5px] text-slate-500">
          {done.map((i) => <li key={i.id}><span className="font-medium text-slate-600">{doneLabel(i)}</span>: {i.reason}</li>)}
        </ul>
      )}
    </section>
  )
}

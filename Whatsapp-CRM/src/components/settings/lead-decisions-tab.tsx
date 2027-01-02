'use client'

/**
 * Settings → AI Agents → Lead AI agent → "Decisions when stuck".
 *
 * When the agent is unsure it asks an owner or admin a short question on
 * Telegram, WhatsApp or here, instead of guessing. Off until switched on.
 * Owners and admins edit; everyone else reads. Nothing shows as saved until
 * the server confirms, and the save button is locked while it runs.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { HelpCircle, Loader2, Send } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import { Switch } from '@/components/ui/switch'
import { LeadAutoRules } from './lead-auto-rules'

interface DecisionSettings {
  decisions_enabled: boolean
  ask_new_chat_leads: 'off' | 'ask' | 'auto_confident'
  ask_assign_when_unsure: boolean
  ask_unknown_answers: boolean
  escalate_after_minutes: number
  default_after_minutes: number
  batch_minutes: number
  handover_customer_message: boolean
}

interface Payload {
  mode: string
  decisions: DecisionSettings
  decisions_alerts_on: boolean
  decisions_recipients: Array<{ name: string; channels: string[] }>
}

const NEW_CHAT: Array<{ value: DecisionSettings['ask_new_chat_leads']; label: string; hint: string }> = [
  { value: 'off', label: 'Off', hint: 'New chats are never turned into leads by the agent.' },
  { value: 'ask', label: 'Ask when unsure', hint: 'You get one question for a chat that may be an enquiry. Nothing is made without your yes.' },
  { value: 'auto_confident', label: 'Create when sure, ask when unsure', hint: 'The agent makes the lead itself when it is very sure (Assist or Autopilot), and asks when it is not.' },
]

const input = 'mt-1.5 h-10 w-full rounded-xl border border-slate-200 px-3 text-[13px] tabular-nums text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30'

export function LeadDecisionsTab({ canEdit, agentOn }: { canEdit: boolean; agentOn: boolean }) {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState<DecisionSettings | null>(null)
  const [nums, setNums] = useState({ escalate: '15', def: '120', batch: '30' })
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sampling, setSampling] = useState(false)
  const loadSeq = useRef(0)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch('/api/lead-agent/settings')
      const j = (await res.json()) as Payload
      if (seq !== loadSeq.current) return
      setData(j)
      setError(null)
      if (!dirtyRef.current && j.decisions) {
        setForm(j.decisions)
        setNums({ escalate: String(j.decisions.escalate_after_minutes), def: String(j.decisions.default_after_minutes), batch: String(j.decisions.batch_minutes) })
      }
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-decisions] load failed', err)
      setError(errorText(err, 'Could not load the settings for decisions.'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const edit = (fn: (f: DecisionSettings) => DecisionSettings) => { setForm((f) => (f ? fn(f) : f)); setDirty(true) }

  async function save() {
    if (saving || !form) return
    const escalate = Number(nums.escalate)
    const def = Number(nums.def)
    const batch = Number(nums.batch)
    if (!Number.isInteger(escalate) || escalate < 5 || escalate > 240) { toast.error('Ask supervisors after: a whole number of minutes from 5 to 240.'); return }
    if (!Number.isInteger(def) || def < 15 || def > 1440) { toast.error('Give up after: a whole number of minutes from 15 to 1440.'); return }
    if (def <= escalate) { toast.error('Give up after must be longer than Ask supervisors after.'); return }
    if (!Number.isInteger(batch) || batch < 0 || batch > 240) { toast.error('Batch every: a whole number of minutes from 0 to 240 (0 = send each at once).'); return }
    setSaving(true)
    try {
      await apiFetch('/api/lead-agent/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decisions_enabled: form.decisions_enabled,
          ask_new_chat_leads: form.ask_new_chat_leads,
          ask_assign_when_unsure: form.ask_assign_when_unsure,
          ask_unknown_answers: form.ask_unknown_answers,
          handover_customer_message: form.handover_customer_message,
          escalate_after_minutes: escalate,
          default_after_minutes: def,
          batch_minutes: batch,
        }),
      })
      toast.success('Decisions when stuck saved.')
      setDirty(false)
      dirtyRef.current = false
      await load()
    } catch (err) {
      console.error('[lead-decisions] save failed', err)
      toast.error(errorText(err, 'Could not save. Nothing was changed.'))
    } finally {
      setSaving(false)
    }
  }

  async function sample() {
    if (sampling) return
    setSampling(true)
    try {
      const res = await apiFetch('/api/lead-agent/decisions/sample', { method: 'POST' })
      const j = (await res.json().catch(() => ({}))) as { message?: string; delivered?: number }
      if ((j.delivered ?? 0) > 0) toast.success(j.message || 'Sample question sent.')
      else toast.error(j.message || 'Nobody could be reached.')
    } catch (err) {
      console.error('[lead-decisions] sample failed', err)
      toast.error(errorText(err, 'Could not send the sample question.'))
    } finally {
      setSampling(false)
    }
  }

  if (error && !data) return <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-[13px] text-rose-700">{error}</div>
  if (!data || !form) return <div className="h-24 animate-pulse rounded-2xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const off = !form.decisions_enabled
  const locked = !canEdit || saving
  const recipients = Array.isArray(data.decisions_recipients) ? data.decisions_recipients : []
  return (
    <section aria-labelledby="lead-decisions-title" className="rounded-xl border border-slate-200 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h4 id="lead-decisions-title" className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
            <HelpCircle className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            Decisions when stuck
          </h4>
          <p className="mt-1 text-[12px] leading-relaxed text-slate-500">
            When the agent is unsure, it asks an owner or admin a short question with buttons on Telegram, WhatsApp or the Leads page, instead of guessing.
            If nobody answers, it asks supervisors, and in the end it does the safe thing: no lead, the lead stays in the pool, and the customer is never messaged.
          </p>
        </div>
        <Switch
          className="mt-1" checked={form.decisions_enabled} disabled={locked}
          onCheckedChange={(v) => edit((f) => ({ ...f, decisions_enabled: v }))}
          aria-label="Decisions when stuck"
        />
      </div>

      {!canEdit && <p className="mt-3 text-[12px] text-slate-500">Only an owner or admin can change this.</p>}
      {!agentOn && <p className="mt-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-[12px] text-amber-800">The agent is off, so no questions are asked. Switch it on in Mode &amp; limits first.</p>}

      <div className={`mt-4 space-y-4 ${off ? 'opacity-60' : ''}`}>
        <fieldset disabled={locked}>
          <legend className="text-[12px] font-medium text-slate-600">New chats: ask whether to make a lead</legend>
          <div className="mt-1.5 space-y-2">
            {NEW_CHAT.map((o) => (
              <label key={o.value} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${form.ask_new_chat_leads === o.value ? 'border-indigo-300 bg-indigo-50/50' : 'border-slate-200'}`}>
                <input type="radio" name="lead-decisions-new-chat" value={o.value} checked={form.ask_new_chat_leads === o.value} onChange={() => edit((f) => ({ ...f, ask_new_chat_leads: o.value }))} className="mt-1 h-4 w-4" />
                <span className="min-w-0">
                  <span className="block text-[13px] font-semibold text-slate-800">{o.label}</span>
                  <span className="mt-0.5 block text-[12px] leading-relaxed text-slate-500">{o.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {([
          ['ask_assign_when_unsure', 'Ask who gets a lead when unsure', 'When nobody is online and on shift, or the chosen person is away. If nobody answers, the lead stays in the pool. Also when a good lead’s owner has left the customer waiting 4 hours or more: you can move it to someone else (at most 3 questions a day). If nobody answers, it stays with its owner.'],
          ['ask_unknown_answers', 'Ask me when the AI can’t answer a customer', 'When a customer is waiting with a question the Knowledge Base cannot answer. Your answer goes to the customer only after you press Send. Send + save to knowledge also adds it to the knowledge review list, where your team approves it first.'],
          ['handover_customer_message', 'Tell the customer who will help them', 'After a lead is handed to someone, the customer gets one short fixed message with that person’s first name, in their language, when the chat allows a message.'],
        ] as const).map(([key, label, hint]) => (
          <div key={key} className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p id={`lead-decisions-${key}`} className="text-[13px] font-medium text-slate-700">{label}</p>
              <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">{hint}</p>
            </div>
            <Switch className="mt-0.5" checked={form[key]} disabled={locked} onCheckedChange={(v) => edit((f) => ({ ...f, [key]: v }))} aria-labelledby={`lead-decisions-${key}`} />
          </div>
        ))}

        <p className="text-[12px] leading-relaxed text-slate-500">Also: when one customer shows up as two contacts with the same number (for example on WhatsApp and Instagram), you are asked whether to merge them, at most 5 a day. Nothing is merged unless you press Merge them, and merging never deletes anything.</p>
        <p className="text-[12px] leading-relaxed text-slate-500">And when one of your biggest leads is writing right now and nobody has called them today, you are asked who should call, at most 3 a day in team hours. Nothing is sent to the customer.</p>

        <div className="grid gap-4 sm:grid-cols-3">
          <label className="block">
            <span className="text-[12px] font-medium text-slate-600">Ask supervisors after (minutes)</span>
            <input name="lead-decisions-escalate" autoComplete="off" type="number" inputMode="numeric" min={5} max={240} value={nums.escalate} disabled={locked} onChange={(e) => { setNums((n) => ({ ...n, escalate: e.target.value })); setDirty(true) }} className={input} />
            <span className="mt-1 block text-[11px] text-slate-400">5 to 240. Default 15.</span>
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-slate-600">Give up after (minutes)</span>
            <input name="lead-decisions-default" autoComplete="off" type="number" inputMode="numeric" min={15} max={1440} value={nums.def} disabled={locked} onChange={(e) => { setNums((n) => ({ ...n, def: e.target.value })); setDirty(true) }} className={input} />
            <span className="mt-1 block text-[11px] text-slate-400">15 to 1440. Then the safe default is used.</span>
          </label>
          <label className="block">
            <span className="text-[12px] font-medium text-slate-600">Batch non-urgent every (minutes)</span>
            <input name="lead-decisions-batch" autoComplete="off" type="number" inputMode="numeric" min={0} max={240} value={nums.batch} disabled={locked} onChange={(e) => { setNums((n) => ({ ...n, batch: e.target.value })); setDirty(true) }} className={input} />
            <span className="mt-1 block text-[11px] text-slate-400">0 to 240. 0 = send each one at once. At most 5 per message.</span>
          </label>
        </div>
      </div>

      {canEdit && <div className="mt-4"><LeadAutoRules /></div>}

      <div className="mt-4 rounded-xl bg-slate-50 px-3.5 py-3 text-[12px] leading-relaxed text-slate-600">
        <p className="font-medium text-slate-700">Who will be asked</p>
        {recipients.length === 0 ? (
          <p className="mt-0.5">Nobody yet. An owner or admin links Telegram or WhatsApp in Admin Chat and switches alerts on for themselves. Until then the questions only show on the Leads page.</p>
        ) : (
          <p className="mt-0.5">{recipients.map((r) => `${r.name} (${r.channels.map((c) => (c === 'telegram' ? 'Telegram' : 'WhatsApp')).join(' + ')})`).join(', ')}</p>
        )}
        {!data.decisions_alerts_on && <p className="mt-1 text-amber-800">Alerts are switched off for the Lead AI agent, so questions are not sent to Telegram or WhatsApp. Switch them on in the Alerts tab.</p>}
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {canEdit ? (
          <button type="button" onClick={() => void sample()} disabled={sampling || dirty} className="inline-flex h-9 items-center gap-2 rounded-xl border border-slate-200 px-3.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
            {sampling ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Send className="h-3.5 w-3.5" aria-hidden="true" />}
            Send a sample question
          </button>
        ) : <span />}
        {canEdit && dirty && (
          <button type="button" onClick={() => void save()} disabled={saving} className="inline-flex h-9 items-center gap-2 rounded-xl bg-primary px-4 text-[13px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        )}
      </div>
      {canEdit && dirty && <p className="mt-1 text-[11px] text-slate-400">Save before sending a sample question.</p>}
    </section>
  )
}

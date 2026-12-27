'use client'

/**
 * Settings → AI Agents → Lead AI → Win back (step 7a).
 *
 * The owner writes an offer, picks which lost reasons it answers and when it
 * ends. Lead AI then writes a message for people lost for those reasons in
 * the last 180 days (30 a day); each one waits in the lead's Lead AI card
 * until a person approves it. Loads when the tab is opened.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'

interface Offer {
  id: string
  offer_text: string
  reasons: string[]
  template: string | null
  ends_at: string
  ended_at?: string | null
  active: boolean
  waiting: number
  sent: number
}
interface OffersData {
  offers: Offer[]
  reasons: Array<{ key: string; label: string }>
  templates: Array<{ name: string; language: string | null }>
}

const MAX_TEXT = 500

function dayText(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function LeadAgentOffers({ canEdit, agentOn }: { canEdit: boolean; agentOn: boolean }) {
  const [data, setData] = useState<OffersData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [text, setText] = useState('')
  const [reasons, setReasons] = useState<string[]>([])
  const [endDate, setEndDate] = useState('')
  const [template, setTemplate] = useState('')
  const [saving, setSaving] = useState(false)
  const [ending, setEnding] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const res = await apiFetch('/api/lead-agent/offers')
      const j = (await res.json()) as OffersData
      if (seq !== loadSeq.current) return
      setData({ offers: Array.isArray(j.offers) ? j.offers : [], reasons: Array.isArray(j.reasons) ? j.reasons.filter((r) => r && typeof r.key === 'string') : [], templates: Array.isArray(j.templates) ? j.templates : [] })
      setError(null)
    } catch (err) {
      console.error('[lead-agent] offers load failed', err)
      if (seq === loadSeq.current) setError(errorText(err, 'Could not load the offers.'))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const toggleReason = (r: string) => setReasons((cur) => (cur.includes(r) ? cur.filter((x) => x !== r) : [...cur, r]))

  const create = async () => {
    if (saving) return
    if (!text.trim()) { toast.error('Write the offer.'); return }
    if (reasons.length === 0) { toast.error('Choose at least one lost reason.'); return }
    if (!endDate) { toast.error('Choose the date the offer ends.'); return }
    // The end of that day on this device, sent with its offset.
    const ends = new Date(`${endDate}T23:59:00`)
    if (Number.isNaN(ends.getTime())) { toast.error('Choose the date the offer ends.'); return }
    // The value is the list position, so two languages of one template stay apart.
    const chosen = template === '' ? null : data?.templates[Number(template)] ?? null
    setSaving(true)
    try {
      await apiFetch('/api/lead-agent/offers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ offer_text: text.trim(), reasons, ends_at: ends.toISOString(), template: chosen?.name ?? null, template_language: chosen?.language ?? null }),
      })
      toast.success('Offer saved. Lead AI will write the messages for your team to approve.')
      setText(''); setReasons([]); setEndDate(''); setTemplate('')
      await load()
    } catch (err) {
      console.error('[lead-agent] offer save failed', err)
      toast.error(errorText(err, 'Could not save the offer.'))
    } finally {
      setSaving(false)
    }
  }

  const end = async (id: string) => {
    if (ending) return
    setEnding(id)
    try {
      await apiFetch(`/api/lead-agent/offers/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'end' }),
      })
      toast.success('Offer ended. Messages not sent yet were cleared.')
      await load()
    } catch (err) {
      console.error('[lead-agent] offer end failed', err)
      toast.error(errorText(err, 'Could not end the offer.'))
    } finally {
      setEnding(null)
    }
  }

  if (!agentOn) return <p className="text-[12px] text-slate-500">The agent is off. Switch it on at the top to win back lost leads.</p>
  if (loading && !data) return <p className="flex items-center gap-2 text-[12px] text-slate-500"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading…</p>
  if (error && !data) {
    return (
      <div className="text-[12px] text-red-600">
        {error} <button type="button" onClick={() => void load()} className="font-semibold underline">Try again</button>
      </div>
    )
  }
  const offers = data?.offers ?? []
  const today = new Date()
  const last = new Date(today.getTime() + 89 * 86_400_000)
  const maxDate = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`
  const minDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`

  return (
    <div className="space-y-4">
      <p className="text-[12px] leading-relaxed text-slate-600">
        When you have an offer, Lead AI writes to people you lost for a matching reason in the last 180 days, up to 30 a day.
        Each message waits in the lead&apos;s Lead AI card until someone on your team approves it. The offer goes out exactly as you write it.
      </p>

      {canEdit && (
        <fieldset className="space-y-3 rounded-xl border border-slate-200 p-3" disabled={saving}>
          <legend className="px-1 text-[13px] font-semibold text-slate-800">New offer</legend>
          <label className="block">
            <span className="text-[12px] font-medium text-slate-600">The offer, in your words</span>
            <textarea
              value={text} onChange={(e) => setText(e.target.value.slice(0, MAX_TEXT))} rows={3} maxLength={MAX_TEXT}
              placeholder="For example: ₹2,000 off the course fee for anyone who joins before 31 January."
              className="mt-1 block w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-800"
            />
            <span className="mt-1 block text-[11px] text-slate-500">{text.length}/{MAX_TEXT}. Include the price and the terms: Lead AI never adds any.</span>
          </label>
          <div>
            <span className="text-[12px] font-medium text-slate-600">Which lost leads does it answer?</span>
            {(data?.reasons ?? []).length === 0 ? (
              <p className="mt-1 text-[12px] text-slate-500">No lost reasons yet. Add them in Settings → Leads → Close reasons.</p>
            ) : (
              <div className="mt-1 flex flex-wrap gap-2">
                {(data?.reasons ?? []).map((r) => (
                  <label key={r.key} className={`inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] ${reasons.includes(r.key) ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-200 text-slate-600'}`}>
                    <input type="checkbox" checked={reasons.includes(r.key)} onChange={() => toggleReason(r.key)} className="h-3.5 w-3.5" />
                    <span className="break-words">{r.label}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="text-[12px] font-medium text-slate-600">Offer ends on</span>
              <input type="date" value={endDate} min={minDate} max={maxDate} onChange={(e) => setEndDate(e.target.value)} className="mt-1 block h-9 w-full rounded-lg border border-slate-200 px-3 text-[13px]" />
            </label>
            <label className="block">
              <span className="text-[12px] font-medium text-slate-600">WhatsApp template (after 24 hours)</span>
              <select value={template} onChange={(e) => setTemplate(e.target.value)} className="mt-1 block h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-[13px]">
                <option value="">None (last 24 hours only)</option>
                {(data?.templates ?? []).map((t, i) => <option key={`${t.name}-${t.language}`} value={String(i)}>{t.language ? `${t.name} (${t.language})` : t.name}</option>)}
              </select>
              <span className="mt-1 block text-[11px] text-slate-500">Most lost leads wrote long ago, so WhatsApp allows only an approved template. Make one that says this offer.</span>
            </label>
          </div>
          <button type="button" onClick={() => void create()} disabled={saving} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-[13px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60">
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} {saving ? 'Saving…' : 'Save offer'}
          </button>
        </fieldset>
      )}

      <div>
        <h4 className="text-[13px] font-semibold text-slate-800">Offers</h4>
        {offers.length === 0 ? (
          <p className="mt-1 text-[12px] text-slate-500">No offers yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {offers.map((o) => (
              <li key={o.id} className="rounded-xl border border-slate-200 p-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 whitespace-pre-wrap break-words text-[13px] text-slate-800">{o.offer_text}</p>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${o.active ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{o.active ? 'Running' : 'Ended'}</span>
                </div>
                <p className="mt-1 break-words text-[11.5px] text-slate-500">
                  For: {o.reasons.join(', ') || '—'} · {o.active ? `Ends ${dayText(o.ends_at)}` : `Ended ${dayText(o.ended_at && o.ended_at < o.ends_at ? o.ended_at : o.ends_at)}`}{o.template ? ` · Template: ${o.template}` : ''}
                </p>
                <p className="mt-1 text-[11.5px] tabular-nums text-slate-600">{o.waiting} waiting for approval · {o.sent} sent</p>
                {canEdit && o.active && (
                  <button type="button" onClick={() => void end(o.id)} disabled={ending !== null} className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-[12px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-60">
                    {ending === o.id && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />} End offer now
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

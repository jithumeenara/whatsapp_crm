'use client'

/**
 * Settings → AI Agents → Lead AI → Practice report (step 4b).
 *
 * In Suggest mode the agent notes what Assist / Autopilot would have done and
 * does none of it. This tab sets that next to what the team actually did in
 * the last 30 days. Read-only; loads when the tab is opened, and on Refresh.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import type { PracticeReport } from '@/lib/lead-agent/practice-report'

function minutes(m: number | null): string {
  if (m === null) return '—'
  if (m < 60) return `${m} min`
  if (m < 1440) {
    const h = Math.floor(m / 60)
    const r = m % 60
    return r ? `${h} h ${r} min` : `${h} h`
  }
  const d = Math.round(m / 1440)
  return `${d} day${d === 1 ? '' : 's'}`
}

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '—')
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function Measure({ title, children, figure, figureLabel }: { title: string; children: React.ReactNode; figure: string; figureLabel: string }) {
  return (
    <div className="rounded-xl border border-slate-200 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-[13px] font-semibold text-slate-800">{title}</h4>
          <div className="mt-1 text-[12px] leading-relaxed text-slate-600">{children}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[18px] font-semibold tabular-nums text-slate-800">{figure}</div>
          <div className="ml-auto max-w-[6.5rem] text-[10.5px] leading-snug text-slate-500">{figureLabel}</div>
        </div>
      </div>
    </div>
  )
}

export function LeadAgentPractice() {
  const [report, setReport] = useState<PracticeReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const res = await apiFetch('/api/lead-agent/practice')
      const j = (await res.json()) as PracticeReport
      if (seq !== loadSeq.current) return
      setReport(j)
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-agent] practice report failed', err)
      setError(errorText(err, 'Could not load the practice report.'))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const refresh = (
    <button
      type="button" onClick={() => void load()} disabled={loading}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60"
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
      {loading ? 'Loading…' : 'Refresh'}
    </button>
  )

  if (error && !report) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-[13px] text-rose-700">
        <span className="min-w-0">{error}</span>
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex h-9 items-center rounded-xl border border-rose-200 bg-white px-3 text-[12px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-60">
          Try again
        </button>
      </div>
    )
  }
  if (!report) return <div className="h-24 animate-pulse rounded-xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const r = report
  const a = r.assign
  const f = r.followUp
  const w = r.waiting
  const d = r.drafts
  const samples = Array.isArray(d?.samples) ? d.samples : []
  const scores = Array.isArray(r.scores) ? r.scores : []
  const notAssigned = Math.max(0, a.total - a.done - a.pending)
  const notReplied = Math.max(0, w.total - w.done - w.pending)
  const sinceText = r.since ? new Date(r.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : null

  return (
    <div className="space-y-3" aria-busy={loading}>
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-[12px] leading-relaxed text-slate-500">
          In Suggest mode the agent practises: it notes what Assist and Autopilot would have done, and does none of it.
          Here is how that compares with what your team did in the last {r.days} days.
        </p>
        {refresh}
      </div>
      {error && <p role="alert" className="text-[12px] text-rose-700">{error}</p>}

      {!r.since ? (
        <div className="rounded-xl border border-dashed border-slate-200 p-4 text-[12px] leading-relaxed text-slate-500">
          Nothing practised yet. Choose <span className="font-medium text-slate-700">Suggest</span> under Mode &amp; limits, and this fills in as leads come in.
        </div>
      ) : (
        <>
          <Measure title="Assigning new leads" figure={pct(a.quick, a.total)} figureLabel="within the hour">
            The AI would have assigned {plural(a.total, 'lead')} at once. Your team assigned {a.done}
            {a.done > 0 && <>, usually after {minutes(a.medianMinutes)}</>}.
            {notAssigned > 0 && <> {plural(notAssigned, 'lead is', 'leads are')} still not assigned.</>}
          </Measure>

          <Measure title="Customers waiting for a person" figure={pct(w.quick, w.total)} figureLabel="answered within the hour">
            {plural(w.total, 'customer was', 'customers were')} waiting for a reply, and the AI would have nudged the owner.
            Your team replied to {w.done}{w.done > 0 && <>, usually after {minutes(w.medianMinutes)}</>}.
            {notReplied > 0 && <> {notReplied} {notReplied === 1 ? 'has' : 'have'} had no reply from a person yet.</>}
          </Measure>

          <Measure title="Follow-ups" figure={pct(f.done, f.total - f.pending)} figureLabel="followed up in 48 h">
            The AI would have planned a follow-up for {plural(f.total, 'lead')}. Your team followed up {f.done} within 48 hours
            (a follow-up set, or a message).{f.pending > 0 && <> {f.pending} {f.pending === 1 ? 'is' : 'are'} still inside the 48 hours.</>}
          </Measure>

          <Measure title="Follow-up messages" figure={`${d.wouldSend}`} figureLabel="Autopilot would send">
            The AI would have messaged {plural(d.total, 'quiet lead')} and wrote {d.written} of the messages (it writes one only when it rates the lead, so it costs no extra AI).
            Your team messaged the customer within 48 hours in {d.done} of these.
          </Measure>

          {samples.length > 0 && (
            <div className="rounded-xl border border-slate-200 p-3">
              <h4 className="text-[13px] font-semibold text-slate-800">The AI&apos;s message next to your team&apos;s</h4>
              <ul className="mt-2 space-y-3">
                {samples.map((s, i) => (
                  <li key={`${s.at}-${i}`} className="grid gap-2 sm:grid-cols-2">
                    <div className="min-w-0 rounded-lg bg-indigo-50/60 px-3 py-2">
                      <div className="text-[10.5px] font-semibold text-indigo-700">AI would have sent</div>
                      <p className="mt-0.5 break-words text-[12px] leading-relaxed text-slate-700">{s.ai}</p>
                    </div>
                    <div className="min-w-0 rounded-lg bg-slate-50 px-3 py-2">
                      <div className="text-[10.5px] font-semibold text-slate-600">Your team sent</div>
                      <p className="mt-0.5 break-words text-[12px] leading-relaxed text-slate-700">{s.team ?? <span className="text-slate-400">Nothing within 48 hours</span>}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {scores.length > 0 && (
            <div className="rounded-xl border border-slate-200 p-3">
              <h4 className="text-[13px] font-semibold text-slate-800">The AI&apos;s rating and how the lead ended</h4>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-[12px] tabular-nums">
                  <thead className="text-slate-500">
                    <tr><th scope="col" className="py-1 pr-3 font-medium">Rated</th><th scope="col" className="py-1 pr-3 font-medium">Leads</th><th scope="col" className="py-1 pr-3 font-medium">Won</th><th scope="col" className="py-1 font-medium">Lost</th></tr>
                  </thead>
                  <tbody className="text-slate-700">
                    {scores.map((s) => (
                      <tr key={s.score} className="border-t border-slate-100">
                        <td className="py-1.5 pr-3 capitalize">{s.score}</td>
                        <td className="py-1.5 pr-3">{s.leads}</td>
                        <td className="py-1.5 pr-3">{s.won} <span className="text-slate-400">({pct(s.won, s.leads)})</span></td>
                        <td className="py-1.5">{s.lost}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">A good rating shows more wins among hot leads than cold ones.</p>
            </div>
          )}

          <p className="text-[11px] text-slate-400">Compared since {sinceText}. The AI did none of this; it only noted it.</p>
        </>
      )}
    </div>
  )
}

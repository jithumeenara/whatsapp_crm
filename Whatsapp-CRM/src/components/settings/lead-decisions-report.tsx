'use client'

/**
 * Settings → AI Agents → Lead AI → Decisions when stuck → Decisions report
 * (1b extra). What the questions of the last 30 days came to, how fast people
 * answered and how often they took the AI's recommendation. Owners and admins
 * only (it names who answered). Read-only; loads when opened (the tab stays
 * mounted, so nothing is read on every settings visit), and on Refresh.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import type { DecisionReport } from '@/lib/lead-agent/decisions/report'

function minutes(m: number | null | undefined): string {
  if (typeof m !== 'number' || !Number.isFinite(m)) return '—'
  if (m < 60) return `${Math.max(0, Math.round(m))} min`
  const h = Math.floor(m / 60)
  const r = Math.round(m % 60)
  return r ? `${h} h ${r} min` : `${h} h`
}

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '—')

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-slate-200 px-3 py-2">
      <div className="text-[18px] font-semibold tabular-nums text-slate-800">{value}</div>
      <div className="text-[11px] leading-snug text-slate-500">{label}</div>
    </div>
  )
}

export function LeadDecisionsReport() {
  const [data, setData] = useState<DecisionReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const res = await apiFetch('/api/lead-agent/decisions/report')
      const j = (await res.json()) as DecisionReport
      if (seq !== loadSeq.current) return
      setData(j)
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-decisions] report failed', err)
      setError(errorText(err, 'Could not load the decisions report.'))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => { if (open) void load() }, [open, load])

  const byKind = Array.isArray(data?.byKind) ? data.byKind : []
  const byPerson = Array.isArray(data?.byPerson) ? data.byPerson : []
  const ai = data?.aiDecided ?? { madeLead: 0, notAsked: 0 }
  const followed = data?.followed ?? { took: 0, of: 0 }
  const via = data?.via ?? { telegram: 0, whatsapp: 0, app: 0 }
  const aiTotal = (ai.madeLead || 0) + (ai.notAsked || 0)
  // Closed on their own were never really put to anyone: left out of "answered by a person".
  const decidable = Math.max(0, (data?.asked ?? 0) - (data?.closed ?? 0))

  return (
    <section className="mt-4 rounded-2xl border border-slate-200 bg-white p-4" aria-busy={loading}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold text-slate-800">Decisions report</h3>
          <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">The questions of the last {data?.days ?? 30} days: who answered, how fast, and how often the AI&apos;s suggestion was taken.</p>
        </div>
        {!open ? (
          <button
            type="button" onClick={() => setOpen(true)} aria-expanded={false}
            className="inline-flex h-9 shrink-0 items-center rounded-xl border border-slate-200 px-3 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          >
            Show report
          </button>
        ) : (
        <button
          type="button" onClick={() => void load()} disabled={loading}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        )}
      </div>

      {error && <p role="alert" className="mt-3 text-[12px] text-rose-700">{error}</p>}
      {open && !data && !error && <div className="mt-3 h-20 animate-pulse rounded-xl bg-slate-50" aria-hidden="true" />}

      {data && (
        data.asked === 0 && aiTotal === 0 && !(data.learned > 0) ? (
          <p className="mt-3 rounded-xl border border-dashed border-slate-200 p-3 text-[12px] text-slate-500">No questions in the last {data.days} days.</p>
        ) : (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Figure value={String(data.asked)} label="questions asked" />
              <Figure value={pct(data.answered, decidable)} label="answered by a person" />
              <Figure value={minutes(data.medianMinutes)} label="usual time to answer" />
              <Figure value={pct(followed.took, followed.of)} label={`AI suggestion taken (of ${followed.of})`} />
            </div>

            {byKind.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[12px] tabular-nums">
                  <thead className="text-slate-500">
                    <tr>
                      <th scope="col" className="py-1 pr-3 font-medium">Question</th>
                      <th scope="col" className="py-1 pr-3 font-medium">Asked</th>
                      <th scope="col" className="py-1 pr-3 font-medium">Answered</th>
                      <th scope="col" className="py-1 pr-3 font-medium">No answer in time</th>
                      <th scope="col" className="py-1 pr-3 font-medium">Closed on its own</th>
                      <th scope="col" className="py-1 font-medium">Open</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-700">
                    {byKind.map((k) => (
                      <tr key={k.kind} className="border-t border-slate-100">
                        <td className="py-1.5 pr-3">{k.label}</td>
                        <td className="py-1.5 pr-3">{k.asked}</td>
                        <td className="py-1.5 pr-3">{k.answered}</td>
                        <td className="py-1.5 pr-3">{k.defaulted}</td>
                        <td className="py-1.5 pr-3">{k.closed}</td>
                        <td className="py-1.5">{k.open}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {byPerson.length > 0 && (
              <div>
                <h4 className="text-[13px] font-semibold text-slate-800">Who answered</h4>
                <ul className="mt-1 space-y-1 text-[12px] text-slate-600">
                  {byPerson.map((p, i) => (
                    <li key={`${p.name}-${i}`} className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate" title={p.name}>{p.name}</span>
                      <span className="shrink-0 tabular-nums">{p.answered}{typeof p.medianMinutes === 'number' ? ` · usually ${minutes(p.medianMinutes)}` : ''}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-[12px] leading-relaxed text-slate-500">
              Answered on Telegram {via.telegram}, WhatsApp {via.whatsapp}, in the app {via.app}.
              {aiTotal > 0 && <> The AI also decided {aiTotal} new chats itself ({ai.madeLead} made into leads, {ai.notAsked} not worth asking about).</>}
              {(data?.learned ?? 0) > 0 && <> It answered {data?.learned} questions itself, as it was allowed to after you took its suggestion 10 times in a row.</>}
              {' '}Sample questions are not counted.
              {data.capped && <> The question figures cover only the newest {data.asked} questions.</>}
            </p>
          </div>
        )
      )}
    </section>
  )
}

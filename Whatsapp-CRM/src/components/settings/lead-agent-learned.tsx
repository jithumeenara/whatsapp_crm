'use client'

/**
 * Settings → AI Agents → Lead AI → What I learned (step 7e).
 *
 * The last seven days: what the agent did, and what it has learned from
 * this business's own closed leads. In Assist and Autopilot the closed
 * week's report also goes to owners and admins on Monday (bell + Telegram). Read-only; loads when the tab is
 * opened, and on Refresh. Owners and admins only (it names staff).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'

interface Learned {
  days: { first: string; last: string }
  did: string[]
  learned: string[]
  closedLeads: number
  partial?: boolean
}

const MIN_CLOSED = 30

function dayLabel(day: string): string {
  const [y, m, d] = String(day ?? '').split('-').map(Number)
  if (!y || !m || !d) return ''
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

function Section({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return (
    <div className="rounded-xl border border-slate-200 p-3">
      <h4 className="text-[13px] font-semibold text-slate-800">{title}</h4>
      {items.length > 0 ? (
        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] leading-relaxed text-slate-600">
          {items.map((t, i) => <li key={i} className="break-words">{t}</li>)}
        </ul>
      ) : (
        <p className="mt-1 text-[12px] leading-relaxed text-slate-500">{empty}</p>
      )}
    </div>
  )
}

export function LeadAgentLearned({ canEdit }: { canEdit: boolean }) {
  const [data, setData] = useState<Learned | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const res = await apiFetch('/api/lead-agent/learned')
      const j = (await res.json()) as Learned
      if (seq !== loadSeq.current) return
      setData(j)
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-agent] learned report failed', err)
      setError(errorText(err, 'Could not load what the Lead AI learned.'))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => { if (canEdit) void load() }, [canEdit, load])

  if (!canEdit) {
    return <p className="text-[12px] text-slate-500">Only an owner or admin can see this report, because it names your team&apos;s best closers.</p>
  }

  const refresh = (
    <button
      type="button" onClick={() => void load()} disabled={loading}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:opacity-60"
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
      {loading ? 'Loading…' : 'Refresh'}
    </button>
  )

  if (error && !data) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-3 text-[13px] text-rose-700">
        <span className="min-w-0">{error}</span>
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex h-9 items-center rounded-xl border border-rose-200 bg-white px-3 text-[12px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-60">
          Try again
        </button>
      </div>
    )
  }
  if (!data) return <div className="h-24 animate-pulse rounded-xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const did = Array.isArray(data.did) ? data.did : []
  const learned = Array.isArray(data.learned) ? data.learned : []
  const closed = typeof data.closedLeads === 'number' ? data.closedLeads : 0
  const first = dayLabel(data.days?.first)
  const last = dayLabel(data.days?.last)

  return (
    <div className="space-y-3" aria-busy={loading}>
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-[12px] leading-relaxed text-slate-500">
          The last seven days{first && last ? ` (${first} to ${last})` : ''}. In Assist and Autopilot, owners and admins also get last week&apos;s report every Monday, in the bell and on Telegram.
        </p>
        {refresh}
      </div>
      {error && <p role="alert" className="text-[12px] text-rose-700">{error}</p>}
      {data.partial && <p role="alert" className="text-[12px] text-amber-700">Some numbers could not be loaded, so this may be incomplete. Try Refresh in a minute.</p>}
      <Section title="What I did" items={did} empty={data.partial ? 'Could not be loaded.' : 'Nothing needed doing in these seven days.'} />
      <Section
        title="What I learned"
        items={learned}
        empty={data.partial ? 'Could not be loaded.' : closed < MIN_CLOSED
          ? `Still learning: ${closed} closed lead${closed === 1 ? '' : 's'} in the last 180 days. Source and ad patterns start at ${MIN_CLOSED}.`
          : 'No clear pattern yet.'}
      />
    </div>
  )
}

'use client'

/** "Drafts to approve": messages the Lead AI agent wrote, waiting for one click. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import { everyWhileVisible } from '@/lib/visible-interval'
import { AgentItemRow, type AgentItem } from './lead-agent-card'
import { OpenDecisions } from './open-decisions'

export function LeadAgentDrafts() {
  const [mode, setMode] = useState('off')
  const [items, setItems] = useState<AgentItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch('/api/lead-agent/actions?status=draft')
      const j = (await res.json()) as { mode: string; items: AgentItem[] }
      if (seq !== loadSeq.current) return
      setMode(typeof j.mode === 'string' ? j.mode : 'off')
      setItems(Array.isArray(j.items) ? j.items : [])
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-agent] drafts load failed', err)
      setError(errorText(err, 'Could not load the drafts to approve.'))
    }
  }, [])

  useEffect(() => {
    void load()
    return everyWhileVisible(() => void load(), 60_000)
  }, [load])

  // Questions the agent is waiting on come first; they hide themselves when there are none (or for people who are not asked).
  const questions = <OpenDecisions />
  if (mode === 'off' && !error) return questions
  if (!error && items.length === 0) return questions
  return (
    <>
    {questions}
    <section aria-labelledby="lead-agent-drafts-title" className="mt-3 rounded-2xl border border-indigo-100 bg-indigo-50/30 p-3 first:mt-0">
      <h3 id="lead-agent-drafts-title" className="text-[13px] font-semibold text-slate-800">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-h-[36px] w-full items-center justify-between rounded-lg text-left hover:text-indigo-700">
          <span>Drafts to approve ({items.length})</span>
          <span className="text-[12px] font-semibold text-indigo-600">{open ? 'Hide' : 'Review'}</span>
        </button>
      </h3>
      {error && <p role="alert" className="mt-1 text-[12px] text-rose-600">{error}</p>}
      {open && <ul className="mt-2 space-y-2">{items.map((i) => <AgentItemRow key={i.id} item={i} showLead onChanged={() => void load()} />)}</ul>}
    </section>
    </>
  )
}

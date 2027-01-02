'use client'

/**
 * Settings → Lead AI → Decisions: the kinds of question the agent now decides itself, after you took its suggestion
 * 10 times in a row and said yes when it asked (src/lib/lead-agent/decisions/learn.ts). Owners and admins only.
 * Stop is locked while it runs, and the list shows what the server returned.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'

interface Rule { group: string; label: string; status: 'asked' | 'on' | 'declined' | 'stopped'; since: string; by: string | null }

function day(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function LeadAutoRules() {
  const [rules, setRules] = useState<Rule[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stopping, setStopping] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch('/api/lead-agent/decisions/auto-rules')
      const j = (await res.json()) as { rules?: Rule[] }
      if (seq !== loadSeq.current) return
      setRules(Array.isArray(j.rules) ? j.rules : [])
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-auto-rules] load failed', err)
      setError(errorText(err, 'Could not load what the Lead AI decides itself.'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function stop(group: string) {
    if (stopping) return
    setStopping(group)
    try {
      const res = await apiFetch('/api/lead-agent/decisions/auto-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ group, action: 'stop' }),
      })
      const j = (await res.json()) as { rules?: Rule[]; stopped?: boolean }
      loadSeq.current++
      setRules(Array.isArray(j.rules) ? j.rules : [])
      toast.success(j.stopped ? 'Stopped. The Lead AI will ask you again.' : 'It was already stopped.')
    } catch (err) {
      console.error('[lead-auto-rules] stop failed', err)
      toast.error(errorText(err, 'Could not stop it. Nothing was changed.'))
    } finally {
      setStopping(null)
    }
  }

  const active = (rules ?? []).filter((r) => r.status === 'on' || r.status === 'asked')
  return (
    <div className="rounded-xl bg-slate-50 px-3.5 py-3 text-[12px] leading-relaxed text-slate-600">
      <p className="font-medium text-slate-700">What the Lead AI decides itself</p>
      {error && <p role="alert" className="mt-0.5 text-rose-700">{error}</p>}
      {!error && rules === null && <p className="mt-0.5 text-slate-400" aria-busy="true">Loading…</p>}
      {!error && rules !== null && active.length === 0 && (
        <p className="mt-0.5">Nothing yet. When you take its suggestion 10 times in a row on who should take a lead, whether a chat is a lead, or who calls a big lead, it asks once whether it may decide those itself. It then tells you each time, with Undo.</p>
      )}
      {active.length > 0 && (
        <ul className="mt-1.5 space-y-2">
          {active.map((r) => (
            <li key={r.group} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="font-medium text-slate-700">{r.label.charAt(0).toUpperCase() + r.label.slice(1)}</span>
                <span className="block text-slate-500">
                  {r.status === 'on'
                    ? `Decides itself since ${day(r.since)}${r.by ? `, allowed by ${r.by}` : ''}.`
                    : 'Waiting for your answer to “Shall I decide these myself?”.'}
                </span>
              </span>
              {r.status === 'on' && (
                <button type="button" onClick={() => void stop(r.group)} aria-label={`Stop deciding ${r.label} itself`} disabled={stopping !== null} className="inline-flex h-9 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
                  {stopping === r.group && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  Stop
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

'use client'

/**
 * Settings → AI Agents → Lead AI agent.
 *
 * Off until an admin switches it on; switching on preselects Assist (the
 * recommended mode). Nothing is saved until the server confirms. Counters
 * refresh while the tab is visible.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Bot, Clock, Loader2 } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { everyWhileVisible } from '@/lib/visible-interval'
import { useAuth } from '@/hooks/use-auth'
import { TrainAgentSection } from '@/components/ai-agents/train-agent-section'
import { AgentAlertsBlock } from '@/components/ai-agents/agent-alerts-block'
import { LeadDecisionsTab } from './lead-decisions-tab'
import { LeadAgentPractice } from './lead-agent-practice'
import { LeadAgentLearned } from './lead-agent-learned'
import { LeadDecisionsReport } from './lead-decisions-report'
import { LeadAgentOffers } from './lead-agent-offers'
import { MODE_COPY, RECOMMENDED_MODE, MAX_DAILY_CAP, type AgentMode } from '@/lib/lead-agent/modes'

interface Payload {
  mode: AgentMode
  daily_cap: number
  template: string | null
  template_language: string | null
  assign_method: AssignMethod
  assign_user_id: string | null
  counters: { qualified: number; assigned: number; followUps: number; drafts: number; sent: number }
  team_hours: { open: boolean; hours: string | null }
  templates: Array<{ name: string; language: string | null }>
}

const MODES: Array<Exclude<AgentMode, 'off'>> = ['suggest', 'assist', 'autopilot']

type AssignMethod = 'round_robin' | 'least_busy' | 'best_closer' | 'specific' | 'pool'
const ASSIGN_OPTIONS: Array<{ value: AssignMethod; label: string; hint: string }> = [
  { value: 'round_robin', label: 'Round robin', hint: 'The team takes turns, among people who are signed in and on shift.' },
  { value: 'least_busy', label: 'Least busy', hint: 'The person with the fewest open chats.' },
  { value: 'best_closer', label: 'Best closer', hint: 'Whoever has the best win rate on leads from the same source, among people signed in and on shift. Nobody gets far more open leads than the rest; with no history yet, the team takes turns.' },
  { value: 'specific', label: 'One person', hint: 'Every new lead goes to the person you pick.' },
  { value: 'pool', label: 'Leave in the pool', hint: 'The agent assigns nobody; your team claims leads from the pool.' },
]
interface Member { user_id: string; full_name: string; email: string; account_role: string }

export function LeadAgentPanel() {
  const { accountRole } = useAuth()
  const canEdit = accountRole === 'owner' || accountRole === 'admin'
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<AgentMode>('off')
  const [cap, setCap] = useState('50')
  const [template, setTemplate] = useState('')
  const [assignMethod, setAssignMethod] = useState<AssignMethod>('round_robin')
  const [assignUser, setAssignUser] = useState('')
  const [members, setMembers] = useState<Member[]>([])
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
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
      if (!dirtyRef.current) {
        setMode(j.mode)
        setCap(String(j.daily_cap))
        setTemplate(j.template ?? '')
        setAssignMethod(ASSIGN_OPTIONS.some((o) => o.value === j.assign_method) ? j.assign_method : 'round_robin')
        setAssignUser(j.assign_user_id ?? '')
      }
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[lead-agent] load failed', err)
      setError(errorText(err, 'Could not load the Lead AI agent settings.'))
    }
  }, [])

  useEffect(() => {
    void load()
    return everyWhileVisible(() => void load(), 60_000)
  }, [load])

  // The people a lead can be given to (anyone who can reply), for "One person".
  useEffect(() => {
    if (!canEdit) return
    let live = true
    apiFetch('/api/profiles')
      .then((r) => r.json() as Promise<{ profiles?: Member[] }>)
      .then((j) => { if (live) setMembers((Array.isArray(j.profiles) ? j.profiles : []).filter((m) => m.account_role !== 'viewer')) })
      .catch((err) => console.error('[lead-agent] could not load the team', err))
    return () => { live = false }
  }, [canEdit])

  const on = mode !== 'off'
  const edit = (fn: () => void) => { fn(); setDirty(true) }

  async function save() {
    if (saving) return
    const capNum = Number(cap)
    if (!Number.isInteger(capNum) || capNum < 0 || capNum > MAX_DAILY_CAP) {
      toast.error(`The daily limit must be a whole number from 0 to ${MAX_DAILY_CAP}.`)
      return
    }
    if (assignMethod === 'specific' && !assignUser) {
      toast.error('Choose the person who gets new leads, or pick another option.')
      return
    }
    setSaving(true)
    try {
      await apiFetch('/api/lead-agent/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode, daily_cap: capNum, template: template || null,
          assign_method: assignMethod, ...(assignMethod === 'specific' ? { assign_user_id: assignUser } : {}),
        }),
      })
      toast.success(mode === 'off' ? 'Lead AI agent switched off.' : 'Lead AI agent saved.')
      setDirty(false)
      dirtyRef.current = false
      await load()
    } catch (err) {
      console.error('[lead-agent] save failed', err)
      toast.error(errorText(err, 'Could not save. Nothing was changed.'))
    } finally {
      setSaving(false)
    }
  }

  if (error && !data) {
    return <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-[13px] text-rose-700">{error}</div>
  }
  if (!data) return <div className="h-24 animate-pulse rounded-2xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const c = data.counters
  return (
    <section aria-labelledby="lead-agent-title" className="rounded-2xl border border-slate-200/80 bg-white p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <div className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 sm:flex">
          <Bot className="h-4 w-4 text-indigo-600" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h3 id="lead-agent-title" className="flex items-center gap-2 text-[14px] font-semibold text-slate-800">Lead AI agent<span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">Live</span></h3>
              <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">
                Works your leads like a sharp sales coordinator: rates them, assigns them, sets follow-ups and nudges your team. It explains every action on the lead&apos;s timeline.
              </p>
            </div>
            <Switch
              className="mt-1"
              checked={on}
              disabled={!canEdit || saving}
              onCheckedChange={(v) => edit(() => setMode(v ? RECOMMENDED_MODE : 'off'))}
              aria-label="Lead AI agent"
            />
          </div>

          {!canEdit && <p className="mt-3 text-[12px] text-slate-500">Only an owner or admin can change this.</p>}

          <Tabs defaultValue="mode" className="mt-4">
            <div className="-mx-1 overflow-x-auto overflow-y-hidden px-1 pb-2">
              <TabsList variant="line" className="h-10 w-max">
                <TabsTrigger value="mode" className="px-3">Mode &amp; limits</TabsTrigger>
                <TabsTrigger value="train" className="px-3">Train your agent</TabsTrigger>
                <TabsTrigger value="alerts" className="px-3">Alerts</TabsTrigger>
                <TabsTrigger value="decisions" className="px-3">Decisions when stuck</TabsTrigger>
                <TabsTrigger value="winback" className="px-3">Win back</TabsTrigger>
                <TabsTrigger value="practice" className="px-3">Practice report</TabsTrigger>
                {canEdit && <TabsTrigger value="learned" className="px-3">What I learned</TabsTrigger>}
              </TabsList>
            </div>

            <TabsContent value="mode" keepMounted className="pt-2">
          {!on && <p className="text-[12px] text-slate-500">The agent is off. Switch it on at the top to choose how much it may do.</p>}
          {on && (
            <>
              <fieldset className="mt-4 space-y-2" disabled={!canEdit || saving}>
                <legend className="sr-only">Mode</legend>
                {MODES.map((m) => (
                  <label key={m} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${mode === m ? 'border-indigo-300 bg-indigo-50/50' : 'border-slate-200'}`}>
                    <input type="radio" name="lead-agent-mode" value={m} checked={mode === m} onChange={() => edit(() => setMode(m))} className="mt-1 h-4 w-4" />
                    <span className="min-w-0">
                      <span className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
                        {MODE_COPY[m].label}
                        {m === RECOMMENDED_MODE && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">Recommended</span>}
                      </span>
                      <span className="mt-0.5 block text-[12px] leading-relaxed text-slate-500">{MODE_COPY[m].text}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[12px] font-medium text-slate-600">Who gets new leads</span>
                  <select
                    name="lead-agent-assign-method"
                    value={assignMethod} disabled={!canEdit || saving}
                    onChange={(e) => edit(() => setAssignMethod(e.target.value as AssignMethod))}
                    className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  >
                    {ASSIGN_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <span className="mt-1 block text-[11px] text-slate-400">{ASSIGN_OPTIONS.find((o) => o.value === assignMethod)?.hint}</span>
                </label>
                {assignMethod === 'specific' && (
                  <label className="block">
                    <span className="text-[12px] font-medium text-slate-600">Person</span>
                    <select
                      name="lead-agent-assign-user"
                      value={assignUser} disabled={!canEdit || saving}
                      onChange={(e) => edit(() => setAssignUser(e.target.value))}
                      className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                    >
                      <option value="">Choose a person…</option>
                      {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.full_name || m.email}</option>)}
                      {assignUser && !members.some((m) => m.user_id === assignUser) && <option value={assignUser}>Current person</option>}
                    </select>
                    <span className="mt-1 block text-[11px] text-slate-400">If this person leaves the team, new leads go round robin instead.</span>
                  </label>
                )}
              </div>

              {mode === 'autopilot' && (
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-[12px] font-medium text-slate-600">Automatic messages per day, whole workspace</span>
                    <input
                      name="lead-agent-daily-cap"
                      autoComplete="off"
                      type="number" inputMode="numeric" min={0} max={MAX_DAILY_CAP} value={cap} disabled={!canEdit || saving}
                      onChange={(e) => edit(() => setCap(e.target.value))}
                      className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 px-3 text-[13px] tabular-nums text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                    />
                    <span className="mt-1 block text-[11px] text-slate-400">Default 50. Also fixed in code: 1 message per lead per 24 hours, 3 per lead per week.</span>
                  </label>
                  <label className="block">
                    <span className="text-[12px] font-medium text-slate-600">Follow-up template (after 24 hours)</span>
                    <select
                      value={template} disabled={!canEdit || saving}
                      onChange={(e) => edit(() => setTemplate(e.target.value))}
                      className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-[13px] text-slate-700 focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                    >
                      <option value="">None (only short texts inside 24 hours)</option>
                      {(Array.isArray(data.templates) ? data.templates : []).map((t) => <option key={`${t.name}-${t.language}`} value={t.name}>{t.name}</option>)}
                    </select>
                    <span className="mt-1 block text-[11px] text-slate-400">Approved templates with at most one variable (first name).</span>
                  </label>
                </div>
              )}

              <div className="mt-4 flex items-start gap-2 rounded-xl bg-slate-50 px-3.5 py-3 text-[12px] leading-relaxed text-slate-600">
                <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                <span>
                  Customer messages go out only in your team&apos;s working hours
                  {data.team_hours?.hours ? ` (${data.team_hours.hours}; ${data.team_hours.open ? 'open now' : 'closed now'})` : ' (no hours are set, so it counts as always open)'}.
                  It never messages anyone who opted out, never a won or lost lead, and stops the moment the customer replies or a person steps in.
                </span>
              </div>

              <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5" aria-label="Today">
                {[
                  ['Qualified', c.qualified], ['Assigned', c.assigned], ['Follow-ups', c.followUps], ['Drafts', c.drafts], ['Sent', c.sent],
                ].map(([k, v]) => (
                  <div key={k as string} className="rounded-xl border border-slate-200 px-3 py-2">
                    <dt className="text-[11px] text-slate-500">{k}</dt>
                    <dd className="text-[18px] font-semibold tabular-nums text-slate-800">{v}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-1 text-[11px] text-slate-400">Today, in your business time zone.</p>
            </>
          )}

          {canEdit && dirty && (
            <div className="mt-4 flex justify-end">
              <button
                type="button" onClick={() => void save()} disabled={saving}
                className="inline-flex h-9 items-center gap-2 rounded-xl bg-primary px-4 text-[13px] font-semibold text-white hover:bg-primary/90 disabled:opacity-60"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          )}

            </TabsContent>

            <TabsContent value="train" keepMounted className="pt-3">
              <TrainAgentSection agentKey="lead" canEdit={canEdit} />
            </TabsContent>

            <TabsContent value="alerts" keepMounted className="pt-3">
              <AgentAlertsBlock agentKey="lead" canEdit={canEdit} />
            </TabsContent>

            <TabsContent value="decisions" keepMounted className="pt-3">
              <LeadDecisionsTab canEdit={canEdit} agentOn={on} />
              {/* Names who answered: owners and admins only. */}
              {canEdit && <LeadDecisionsReport />}
            </TabsContent>

            {/* Not kept mounted: the offers are read when the tab is opened. */}
            <TabsContent value="winback" className="pt-3">
              <LeadAgentOffers canEdit={canEdit} agentOn={on} />
            </TabsContent>

            {/* Not kept mounted: the report is read when the tab is opened. */}
            <TabsContent value="practice" className="pt-3">
              <LeadAgentPractice mode={data.mode} canEdit={canEdit} />
            </TabsContent>

            {/* Step 7e. Not kept mounted: read when the tab is opened. Owners and admins only (it names staff). */}
            {canEdit && (
              <TabsContent value="learned" className="pt-3">
                <LeadAgentLearned canEdit={canEdit} />
              </TabsContent>
            )}
          </Tabs>
        </div>
      </div>
    </section>
  )
}

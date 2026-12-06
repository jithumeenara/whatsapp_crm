'use client'

/**
 * "Alerts" block for any AI agent's settings: a switch, the channels, the
 * kinds of alert, and a test button. Reusable — pass the agent's key.
 *
 * Off by default. "Saved" appears only after the server confirms. The test
 * alert is sent from the saved settings (the server sends it, to the same
 * people and the same way as a real one).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BellRing, Loader2 } from 'lucide-react'
import { apiFetch, errorText } from '@/lib/api-fetch'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { PROFILE_CHANGED } from '@/components/ai-agents/train-agent-section'
import { ALERT_CHANNELS, ALERT_KINDS, ALERT_KIND_LABEL, type AlertChannel, type AlertKind } from '@/lib/ai-agents/profile'

interface Saved {
  alerts_enabled: boolean
  alert_channels: AlertChannel[]
  alert_on: AlertKind[]
}

const CHANNEL_LABEL: Record<AlertChannel, string> = { telegram: 'Telegram', whatsapp: 'WhatsApp' }

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x))
}

export function AgentAlertsBlock({ agentKey, canEdit }: { agentKey: string; canEdit: boolean }) {
  const [saved, setSaved] = useState<Saved | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [channels, setChannels] = useState<AlertChannel[]>([])
  const [kinds, setKinds] = useState<AlertKind[]>([])
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const apply = useCallback((p: Saved) => {
    setSaved(p)
    setEnabled(p.alerts_enabled)
    setChannels(p.alert_channels)
    setKinds(p.alert_on)
  }, [])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/profile`)
      const j = (await res.json()) as { profile?: Partial<Saved> }
      if (seq !== loadSeq.current) return
      const p = j.profile ?? {}
      apply({
        alerts_enabled: Boolean(p.alerts_enabled),
        alert_channels: Array.isArray(p.alert_channels) ? p.alert_channels : [],
        alert_on: Array.isArray(p.alert_on) ? p.alert_on : [],
      })
      setError(null)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[agent-alerts] load failed', err)
      setError(errorText(err, 'Could not load the alert settings.'))
    }
  }, [agentKey, apply])

  useEffect(() => { void load() }, [load])

  const dirty = saved !== null && (enabled !== saved.alerts_enabled || !sameList(channels, saved.alert_channels) || !sameList(kinds, saved.alert_on))
  // Training was restored on this agent: re-read, unless there are unsaved alert changes.
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  useEffect(() => {
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ agentKey?: string }>).detail?.agentKey !== agentKey || dirtyRef.current) return
      void load()
    }
    window.addEventListener(PROFILE_CHANGED, onChanged)
    return () => window.removeEventListener(PROFILE_CHANGED, onChanged)
  }, [agentKey, load])
  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const toggle = <T extends string>(list: T[], v: T, set: (l: T[]) => void) => {
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v])
    setJustSaved(false)
    setTestResult(null)
  }

  async function save() {
    if (saving || !dirty) return
    setSaving(true)
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alerts_enabled: enabled, alert_channels: channels, alert_on: kinds }),
      })
      const j = (await res.json()) as { profile: Saved }
      apply(j.profile)
      setJustSaved(true)
      toast.success('Alert settings saved.')
    } catch (err) {
      console.error('[agent-alerts] save failed', err)
      toast.error(errorText(err, 'Could not save. Nothing was changed.'))
    } finally {
      setSaving(false)
    }
  }

  async function sendTest() {
    if (testing) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await apiFetch(`/api/ai-agents/${agentKey}/alerts/test`, { method: 'POST' })
      const j = (await res.json()) as { message?: string }
      setTestResult(j.message ?? 'Test alert sent.')
    } catch (err) {
      console.error('[agent-alerts] test failed', err)
      setTestResult(errorText(err, 'Could not send the test alert.'))
    } finally {
      setTesting(false)
    }
  }

  if (error && !saved) {
    return <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-[12.5px] text-rose-700">{error}</div>
  }
  if (!saved) return <div className="h-20 animate-pulse rounded-xl border border-slate-200/80 bg-slate-50" aria-busy="true" />

  const editable = canEdit && !saving
  return (
    <section aria-labelledby={`alerts-${agentKey}-title`} className="rounded-xl border border-slate-200 p-3.5 sm:p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h4 id={`alerts-${agentKey}-title`} className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
            <BellRing className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            Alerts
          </h4>
          <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">
            Tell your team on Telegram and WhatsApp when this agent needs a person. Goes to the same people as handover alerts, and at most once a day for each lead.
          </p>
        </div>
        <Switch
          className="mt-0.5"
          checked={enabled}
          disabled={!editable}
          onCheckedChange={(v) => { setEnabled(v); setJustSaved(false); setTestResult(null) }}
          aria-label="Send alerts for this agent"
        />
      </div>

      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <fieldset disabled={!editable} className="min-w-0">
          <legend className="text-[12px] font-medium text-slate-600">Send on</legend>
          <div className="mt-1 flex flex-wrap gap-2">
            {ALERT_CHANNELS.map((c) => (
              <label key={c} className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 text-[13px] text-slate-700 has-[:checked]:border-indigo-300 has-[:checked]:bg-indigo-50/50">
                <input type="checkbox" className="h-4 w-4" checked={channels.includes(c)} onChange={() => toggle(channels, c, setChannels)} />
                {CHANNEL_LABEL[c]}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={!editable} className="min-w-0">
          <legend className="text-[12px] font-medium text-slate-600">Alert me when</legend>
          <div className="mt-1 flex flex-wrap gap-2">
            {ALERT_KINDS.map((k) => (
              <label key={k} className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 text-[13px] text-slate-700 has-[:checked]:border-indigo-300 has-[:checked]:bg-indigo-50/50">
                <input type="checkbox" className="h-4 w-4" checked={kinds.includes(k)} onChange={() => toggle(kinds, k, setKinds)} />
                {ALERT_KIND_LABEL[k]}
              </label>
            ))}
          </div>
        </fieldset>
      </div>

      {enabled && channels.length === 0 && (
        <p role="status" className="mt-3 text-[12px] text-amber-700">Tick at least one channel, or no alert will be sent.</p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canEdit && (
          <>
            <Button type="button" onClick={() => void save()} disabled={!dirty || saving}>
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {saving ? 'Saving…' : 'Save alerts'}
            </Button>
            <Button type="button" variant="outline" onClick={() => void sendTest()} disabled={testing || dirty || saving}>
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {testing ? 'Sending…' : 'Send test alert'}
            </Button>
            {dirty && <span className="text-[11.5px] text-slate-500">Save first to test these settings.</span>}
            {justSaved && !dirty && <span role="status" className="text-[12px] font-medium text-emerald-700">Saved</span>}
          </>
        )}
        {!canEdit && <span className="text-[12px] text-slate-500">Only an owner or admin can change this.</span>}
      </div>
      {testResult && <p role="status" className="mt-2 text-[12px] leading-relaxed text-slate-600">{testResult}</p>}
    </section>
  )
}

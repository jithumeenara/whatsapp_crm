'use client'

// ============================================================
// MyAlertsCard — Settings → Members, for the signed-in member.
//
// Every member links their OWN Telegram and gets the alerts for their own
// leads there; every alert also shows in the bell, so nothing depends on
// Telegram. States: not connected, waiting for Start, connected, needs
// attention (blocked bot), no bot connected by the business yet.
// Nothing says "saved" or "connected" before the server confirmed it.
// ============================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, BellRing, CheckCircle2, ExternalLink, Loader2, Send, Unplug } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { ErrorBanner } from '@/components/ui/error-banner'
import { useConfirm } from '@/hooks/use-confirm'
import { useAuth } from '@/hooks/use-auth'
import { apiFetch, errorText } from '@/lib/api-fetch'
import { everyWhileVisible } from '@/lib/visible-interval'
import { KIND_GROUPS, KIND_INFO, type AlertKind, type LinkStatus } from '@/lib/notifications/member-alerts'

interface MyState {
  status: LinkStatus
  name: string | null
  linked_at: string | null
  last_error: string | null
  expires_at: string | null
  kinds: Record<AlertKind, boolean>
  quiet_outside_hours: boolean
  bot_connected: boolean
  /** The member has working hours set (quiet hours need them). */
  has_working_hours?: boolean
}

interface Connect {
  link: string
  qr: string | null
  expires_at: string
}

const POLL_MS = 3_000

function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Owns its own one-second clock, so the rest of the card does not redraw every second. */
export function Countdown({ expiresAt, onExpired }: { expiresAt: string; onExpired: () => void }) {
  // The last tick of the clock; the time left is worked out from it, so a renewed link (a new
  // expiresAt) shows its own time at once instead of the old one until the next tick.
  const [nowMs, setNowMs] = useState(() => Date.now())
  const fired = useRef(false)
  useEffect(() => {
    fired.current = false
    const tick = () => {
      setNowMs(Date.now())
      if (new Date(expiresAt).getTime() - Date.now() <= 0 && !fired.current) {
        fired.current = true
        onExpired()
      }
    }
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
  }, [expiresAt, onExpired])
  return <span className="tabular-nums">{mmss(new Date(expiresAt).getTime() - nowMs)} left</span>
}

/** "7 Dec 2026" in the business's time zone (the browser's zone could show another day). */
function businessDay(iso: string, timeZone: string): string {
  const opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }
  try {
    return new Date(iso).toLocaleDateString('en-IN', { ...opts, timeZone })
  } catch {
    return new Date(iso).toLocaleDateString('en-IN', opts)
  }
}

function StatusPill({ state }: { state: MyState }) {
  const attention = state.status === 'linked' && Boolean(state.last_error)
  const meta =
    attention
      ? { label: 'Needs attention', cls: 'bg-amber-50 text-amber-800', dot: 'bg-amber-500' }
      : state.status === 'linked'
        ? { label: 'Connected', cls: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' }
        : state.status === 'waiting'
          ? { label: 'Waiting', cls: 'bg-indigo-50 text-indigo-700', dot: 'bg-indigo-500' }
          : { label: 'Not connected', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' }
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${meta.cls}`}>
      <span className={`size-1.5 rounded-full ${meta.dot}`} aria-hidden="true" />
      {meta.label}
    </span>
  )
}

export function MyAlertsCard() {
  const confirm = useConfirm()
  const { account } = useAuth()
  const [state, setState] = useState<MyState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [connect, setConnect] = useState<Connect | null>(null)
  const [busy, setBusy] = useState<'connect' | 'test' | 'disconnect' | 'prefs' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const loadSeq = useRef(0)
  const prevStatus = useRef<LinkStatus | null>(null)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch('/api/me/telegram-link', { cache: 'no-store' })
      const body = (await res.json()) as MyState
      if (seq !== loadSeq.current) return
      setState(body)
      setLoadError(null)
      if (prevStatus.current === 'waiting' && body.status === 'linked') {
        toast.success('Telegram connected. Your lead alerts will come here.')
        setConnect(null)
      }
      if (body.status !== 'waiting' && body.status !== 'linked') setConnect(null)
      prevStatus.current = body.status
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error('[MyAlertsCard] load failed', err)
      setLoadError(errorText(err, 'Could not load your alert settings.'))
    }
  }, [])

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(t)
  }, [load])

  // While waiting for Start: look every few seconds, only while the tab is visible; stops when linked or expired.
  const waiting = state?.status === 'waiting'
  useEffect(() => {
    if (!waiting) return
    return everyWhileVisible(() => void load(), POLL_MS)
  }, [waiting, load])

  async function startConnect() {
    if (busy) return
    setBusy('connect')
    setNotice(null)
    try {
      const res = await apiFetch('/api/me/telegram-link', { method: 'POST' })
      const body = (await res.json()) as Connect
      setConnect(body)
      await load()
    } catch (err) {
      console.error('[MyAlertsCard] connect failed', err)
      setNotice(errorText(err, 'Could not start connecting Telegram.'))
    } finally {
      setBusy(null)
    }
  }

  async function sendTest() {
    if (busy) return
    setBusy('test')
    try {
      await apiFetch('/api/me/telegram-link/test', { method: 'POST' })
      toast.success('Test alert sent. Check Telegram.')
      await load()
    } catch (err) {
      console.error('[MyAlertsCard] test failed', err)
      toast.error(errorText(err, 'The test alert did not go through.'))
      await load()
    } finally {
      setBusy(null)
    }
  }

  async function cancelConnect() {
    if (busy) return
    setBusy('disconnect')
    try {
      await apiFetch('/api/me/telegram-link', { method: 'DELETE' })
      setConnect(null)
      await load()
    } catch (err) {
      console.error('[MyAlertsCard] cancel failed', err)
      toast.error(errorText(err, 'Could not cancel.'))
    } finally {
      setBusy(null)
    }
  }

  async function disconnect() {
    if (busy) return
    const ok = await confirm({
      title: 'Disconnect Telegram?',
      description: 'Your lead alerts stop coming to Telegram. They still show in the bell. You can connect again any time.',
      confirmLabel: 'Disconnect',
      variant: 'destructive',
    })
    if (!ok) return
    setBusy('disconnect')
    try {
      await apiFetch('/api/me/telegram-link', { method: 'DELETE' })
      setConnect(null)
      toast.success('Telegram disconnected.')
      await load()
    } catch (err) {
      console.error('[MyAlertsCard] disconnect failed', err)
      toast.error(errorText(err, 'Could not disconnect Telegram.'))
    } finally {
      setBusy(null)
    }
  }

  async function savePrefs(patch: { kinds?: Partial<Record<AlertKind, boolean>>; quiet_outside_hours?: boolean }) {
    if (busy) return
    setBusy('prefs')
    try {
      const res = await apiFetch('/api/me/telegram-link', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const body = (await res.json()) as Omit<MyState, 'bot_connected'>
      setState((prev) => (prev ? { ...prev, kinds: body.kinds, quiet_outside_hours: body.quiet_outside_hours } : prev))
      toast.success('Saved.')
    } catch (err) {
      console.error('[MyAlertsCard] save failed', err)
      toast.error(errorText(err, 'Could not save your choices.'))
    } finally {
      setBusy(null)
    }
  }

  if (loadError && !state) {
    return <ErrorBanner message={loadError} onRetry={() => void load()} />
  }
  if (!state) {
    return <div className="h-56 animate-pulse rounded-2xl bg-slate-100 motion-reduce:animate-none" aria-busy="true" aria-label="Loading your alert settings" />
  }

  const linked = state.status === 'linked'
  const broken = linked && Boolean(state.last_error)
  const showPanel = state.status === 'waiting' && connect !== null
  const linkedOn = state.linked_at ? businessDay(state.linked_at, account?.timezone ?? 'Asia/Kolkata') : null

  return (
    <section aria-labelledby="my-alerts-title" className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <header className="flex items-start gap-3 border-b border-slate-100 px-5 py-4">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-700" aria-hidden="true">
          <BellRing className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="my-alerts-title" className="text-[15px] font-semibold text-slate-900">My alerts</h2>
          <p className="mt-0.5 text-[12.5px] leading-relaxed text-slate-500">
            Alerts about your own leads come to your Telegram. Every alert also shows in the bell, so you never depend on Telegram alone.
          </p>
        </div>
        <StatusPill state={state} />
      </header>

      <div className="space-y-5 p-5">
        {/* ── Connection ── */}
        <div className="space-y-3">
          {notice && <ErrorBanner message={notice} tone="warning" />}

          {!state.bot_connected && !linked && !showPanel ? (
            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-[12.5px] text-amber-800" role="status">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                Your business hasn&apos;t connected a Telegram bot yet — ask the owner: Settings → Channels → Telegram.
              </span>
            </div>
          ) : null}

          {broken && state.last_error ? (
            <ErrorBanner
              tone="warning"
              message={state.last_error}
              onRetry={busy ? undefined : () => void startConnect()}
              retryLabel="Reconnect"
            />
          ) : null}

          {state.status === 'expired' && !showPanel ? (
            <p className="text-[12.5px] text-amber-800" role="status">That link ran out. Start again to get a new one.</p>
          ) : null}

          {linked ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <CheckCircle2 className="size-5 shrink-0 text-emerald-600" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="break-words text-[13px] font-medium text-slate-800">Connected as {state.name ?? 'your Telegram'}</p>
                  {linkedOn ? <p className="text-[11.5px] text-slate-500">Since {linkedOn}</p> : null}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void sendTest()} disabled={busy !== null}>
                  {busy === 'test' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Send className="size-3.5" aria-hidden="true" />}
                  Send test alert
                </Button>
                <Button variant="outline" size="sm" onClick={() => void disconnect()} disabled={busy !== null} className="text-rose-700">
                  <Unplug className="size-3.5" aria-hidden="true" />
                  Disconnect
                </Button>
              </div>
            </div>
          ) : showPanel && connect ? (
            <div className="grid gap-4 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4 sm:grid-cols-[auto_minmax(0,1fr)]">
              {connect.qr ? (
                // The QR is a data URL made on the server; the link beside it does the same job.
                // eslint-disable-next-line @next/next/no-img-element
                <img src={connect.qr} alt="QR code that opens the CRM bot in Telegram" width={160} height={160} className="mx-auto size-40 rounded-lg border border-slate-200 bg-white p-1.5 sm:mx-0" />
              ) : null}
              <div className="min-w-0 space-y-3">
                <ol className="list-decimal space-y-1 pl-4 text-[13px] text-slate-700">
                  <li>Scan the code with your phone, or press <span className="font-medium">Open Telegram</span>.</li>
                  <li>In Telegram, press <span className="font-medium">Start</span>.</li>
                </ol>
                <div className="flex flex-wrap gap-2">
                  <Button render={<a href={connect.link} target="_blank" rel="noopener noreferrer" />} nativeButton={false}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    Open Telegram
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void cancelConnect()} disabled={busy !== null}>Cancel</Button>
                </div>
                {/* Only the words are announced; the ticking clock sits outside the live region. */}
                <p className="flex items-center gap-2 text-[12px] text-slate-600">
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  <span role="status" aria-live="polite">Waiting for you to press Start…</span>
                  <Countdown expiresAt={connect.expires_at} onExpired={() => void load()} />
                </p>
              </div>
            </div>
          ) : state.status === 'waiting' ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 text-[12.5px] text-slate-600" role="status">
                A link is waiting for you to press Start in Telegram. If you closed it, get a new one.
              </p>
              <Button variant="outline" size="sm" onClick={() => void startConnect()} disabled={busy !== null}>
                {busy === 'connect' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                Get a new link
              </Button>
            </div>
          ) : !broken ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 text-[12.5px] text-slate-600">
                Connect your Telegram to get a message the moment a lead is given to you or a customer asks for a person.
              </p>
              <Button size="sm" onClick={() => void startConnect()} disabled={busy !== null || !state.bot_connected}>
                {busy === 'connect' ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                Connect Telegram
              </Button>
            </div>
          ) : null}
        </div>

        {/* ── Choices ── */}
        <div className="space-y-4 border-t border-slate-100 pt-5">
          <p className="text-[13px] font-semibold text-slate-800">What to tell me about</p>
          {KIND_GROUPS.map((group) => (
            <fieldset key={group.id} className="min-w-0 space-y-1">
              <legend className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{group.title}</legend>
              {group.kinds.map((kind) => {
                const info = KIND_INFO[kind]
                return (
                  <div key={kind} className="flex items-center gap-3 rounded-lg px-1 py-1.5">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] text-slate-800">{info.label}</p>
                      <p className="text-[11.5px] text-slate-500">{info.help}</p>
                    </div>
                    <Switch
                      checked={state.kinds[kind]}
                      disabled={busy !== null}
                      onCheckedChange={(v) => void savePrefs({ kinds: { [kind]: Boolean(v) } })}
                      aria-label={info.label}
                    />
                  </div>
                )
              })}
            </fieldset>
          ))}
          <div className="flex items-center gap-3 rounded-lg border-t border-slate-100 px-1 pt-4">
            <div className="min-w-0 flex-1">
              <p className="text-[13px] text-slate-800">Quiet outside my working hours</p>
              <p className="text-[11.5px] text-slate-500">
                {state.has_working_hours === false
                  ? 'No working hours set — quiet hours have no effect. Ask your admin to set your hours.'
                  : 'Keeps non-urgent alerts back when you are off shift. Urgent alerts still come. Your hours are set by your admin.'}
              </p>
            </div>
            <Switch
              checked={state.quiet_outside_hours}
              disabled={busy !== null}
              onCheckedChange={(v) => void savePrefs({ quiet_outside_hours: Boolean(v) })}
              aria-label="Quiet outside my working hours"
            />
          </div>
        </div>
      </div>
    </section>
  )
}

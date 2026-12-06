/**
 * What an AI agent's alert says. A thin wrapper over the shared alert layout
 * (src/lib/alerts/format.ts): it only decides the wording and which buttons
 * make sense for the three kinds of alert an agent can raise.
 *
 *   stuck         🟠  the agent cannot move a lead forward
 *   needs_advice  🟡  the agent wants a person to decide
 *   error         🔴  something failed
 *
 * Pure. Times are shown in the business's time zone, passed in by the
 * caller; this file never reads the server clock or zone. Only the
 * customer's first name-ish text goes in, never a phone number.
 */
import { formatAlert, safeHttpsUrl, type AlertButton, type AlertInput, type AlertTone, type FormattedAlert } from '@/lib/alerts/format'
import { cutText } from '@/lib/safe-cut'
import type { AlertKind } from './profile'

const KIND: Record<AlertKind, { tone: AlertTone; label: string; actions: string[] }> = {
  stuck: {
    tone: 'warn',
    label: 'stuck',
    actions: ['Open the lead and decide the next step.', 'Reply to the customer yourself, or assign the lead to a colleague.'],
  },
  needs_advice: {
    tone: 'info',
    label: 'needs your advice',
    actions: ['Open the lead and tell your team what to do.', 'If this keeps coming up, adjust the agent’s instructions.'],
  },
  error: {
    tone: 'error',
    label: 'error',
    actions: ['Open the lead and check it.', 'If it keeps happening, tell your admin.'],
  },
}

export interface AgentAlertContent {
  /** "Lead AI". */
  agentName: string
  kind: AlertKind
  /** One line: what happened. */
  headline: string
  /** The customer's name, if the reader may see it. A phone number is never shown. */
  customerName?: string | null
  /** whatsapp, instagram, … */
  channel?: string | null
  /** When it started waiting. Needs `timeZone` and `now`. */
  since?: Date | null
  /** Why, in plain words. */
  why?: string | null
  actions?: string[]
  leadUrl?: string | null
  chatUrl?: string | null
  settingsUrl?: string | null
  /** A sample alert: one button only, and it says so. */
  isTest?: boolean
  /** The business's IANA zone (businessTimezone). */
  timeZone: string
  /** Passed in, so the layout stays pure and testable. */
  now: Date
}

const PHONEISH = /^[+()\d\s.-]{6,}$/

/** A name safe to show: never a bare phone number. */
export function displayName(name: string | null | undefined): string | null {
  const t = (name ?? '').replace(/\s+/g, ' ').trim()
  if (!t || PHONEISH.test(t)) return null
  return cutText(t, 60)
}

const CHANNEL_LABEL: Record<string, string> = {
  whatsapp: 'WhatsApp', instagram: 'Instagram', messenger: 'Messenger', facebook: 'Facebook', telegram: 'Telegram',
  website: 'Website chat', email: 'Email', sms: 'SMS', phone: 'Phone',
}

/** "since 4 Dec, 2:30 pm (3 h)" in the business zone. */
export function waitingText(since: Date, now: Date, timeZone: string): string {
  const when = new Intl.DateTimeFormat('en-IN', { timeZone, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(since).replace(/[  ]/g, ' ')
  const mins = Math.max(0, Math.round((now.getTime() - since.getTime()) / 60_000))
  const span = mins < 60 ? `${Math.max(1, mins)} min` : mins < 48 * 60 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} days`
  return `since ${when.replace(/\b(am|pm)\b/i, (m) => m.toLowerCase())} (${span})`
}

export function formatAgentAlert(c: AgentAlertContent): FormattedAlert {
  const k = KIND[c.kind]
  const fields: AlertInput['fields'] = []
  const name = displayName(c.customerName)
  if (name) fields.push({ label: 'Lead', value: name })
  if (c.channel) fields.push({ label: 'Channel', value: CHANNEL_LABEL[c.channel.toLowerCase()] ?? c.channel })
  if (c.since && !Number.isNaN(c.since.getTime())) fields.push({ label: 'Waiting', value: waitingText(c.since, c.now, c.timeZone) })
  if (c.why) fields.push({ label: 'Why', value: c.why })

  const lead = safeHttpsUrl(c.leadUrl)
  const chat = safeHttpsUrl(c.chatUrl)
  const settings = safeHttpsUrl(c.settingsUrl)
  const buttons: AlertButton[] = []
  if (c.isTest) {
    // A test alert has no real lead: one button, to the place it was sent from.
    if (settings) buttons.push({ text: 'Agent settings', url: settings })
  } else {
    if (lead) buttons.push({ text: 'Open lead', url: lead })
    else if (chat) buttons.push({ text: 'Open chat', url: chat })
    // The settings button only where the fix is a setting.
    if (c.kind === 'needs_advice' && settings) buttons.push({ text: 'Agent settings', url: settings })
  }

  return formatAlert({
    tone: k.tone,
    title: `${c.agentName} — ${k.label}${c.isTest ? ' (test)' : ''}`,
    headline: c.headline,
    fields,
    actions: c.actions?.length ? c.actions : c.isTest ? ['Nothing to do: this is only a test.'] : k.actions,
    buttons,
  })
}

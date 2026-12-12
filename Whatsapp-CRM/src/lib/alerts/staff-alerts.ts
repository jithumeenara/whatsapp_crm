/**
 * What each staff alert says, on the shared layout (src/lib/alerts/format.ts).
 *
 * One builder per kind of alert: handover, new contact, Data Store record,
 * account warning, and the Admin Chat brief / waiting alerts. Each returns an
 * AlertInput; the sender passes it to formatAlert, which escapes every value
 * for the channel (Telegram HTML, WhatsApp bold) and caps the length.
 *
 * Pure: no database, no network, no clock. No next/server import, because
 * the sweeps started by server.ts reach this file. Only what the caller
 * passes in appears in the text, and callers never pass secrets, ID numbers
 * or bank details. WhatsApp template alerts do not use this text at all:
 * their variables are filled by the callers exactly as before.
 */
import type { AlertButton, AlertInput } from './format'
import { safeHttpsUrl } from './format'
import { CHANNEL_NAMES, dayLabel, type BriefStats } from '@/lib/admin-chat/brief-rules'

/** A link inside the app, from its configured https address only. */
export function appLink(path: string): string | null {
  const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
  return safeHttpsUrl(`${base}${path}`)
}

/** "919847012345" → "9198••••2345": enough to recognise, not to call. */
export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, '')
  if (d.length < 6) return '••••'
  return `${d.slice(0, 4)}${'•'.repeat(Math.max(2, d.length - 8))}${d.slice(-4)}`
}

/** The inner text is cut first (158 characters at most, with "…"), then wrapped, so the closing quote survives the 160 cap. */
function quoted(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (chars.length === 0) return ''
  const inner = chars.length > 158 ? `${chars.slice(0, 157).join('').trimEnd()}…` : chars.join('')
  return `"${inner}"`
}

function button(text: string, url: string | null | undefined): AlertButton[] {
  const safe = safeHttpsUrl(url)
  return safe ? [{ text, url: safe }] : []
}

/**
 * The assistant (or a chatbot step) handed a chat to a person.
 * `scope` is the reader's Admin Chat scope: "actions" sees everything,
 * "lookup" sees the number masked, "reports" sees no personal details.
 */
export function handoverAlert(a: {
  who: string
  phone: string
  reason: string
  quote: string
  scope?: string
  chatUrl?: string | null
}): AlertInput {
  const base = { tone: 'warn' as const, title: 'Needs a person', headline: 'A customer needs a person' }
  if (a.scope === 'reports') {
    return {
      ...base,
      fields: [{ label: 'Reason', value: a.reason }],
      actions: ['Open the Inbox in the CRM to see who it is.'],
      buttons: button('Open inbox', a.chatUrl),
    }
  }
  // As before: only "actions" sees the number whole; any other scope sees it masked.
  const phone = a.scope === 'actions' ? a.phone : maskPhone(a.phone)
  const who = a.scope === 'actions' || a.who !== a.phone ? a.who : phone
  return {
    ...base,
    fields: [
      { label: 'From', value: who },
      { label: 'Number', value: phone },
      { label: 'Reason', value: a.reason },
      { label: 'They said', value: quoted(a.quote) },
    ],
    actions: ['Open the chat and reply to the customer.'],
    buttons: button('Open chat', a.chatUrl),
  }
}

/** A number nobody has seen before wrote in. */
export function newContactAlert(a: { who: string; phone: string; channel: string; quote: string; chatUrl?: string | null }): AlertInput {
  return {
    tone: 'info',
    title: 'New contact',
    headline: 'A new contact just messaged',
    fields: [
      { label: 'Name', value: a.who },
      { label: 'Number', value: a.phone },
      { label: 'Channel', value: a.channel },
      { label: 'They said', value: quoted(a.quote) },
    ],
    buttons: button('Open chat', a.chatUrl),
  }
}

/** A row arrived in a Data Store table. `lines` are already chosen for display (no sensitive questions). */
export function recordAlert(a: {
  tableName: string
  via: string
  note?: string | null
  lines: Array<{ label: string; value: string }>
  customer?: string | null
  recordUrl?: string | null
}): AlertInput {
  return {
    tone: 'info',
    title: `New in ${a.tableName}`,
    headline: a.note?.trim() || 'A new record was added',
    // Via and Customer come first: when a record has many long answers, the trim drops those from the bottom.
    fields: [{ label: 'Via', value: a.via }, { label: 'Customer', value: a.customer ?? '' }, ...a.lines],
    buttons: button('Open record', a.recordUrl),
  }
}

/**
 * Something about the business's WhatsApp account the team should know.
 * `headline` is short; `fields` carry figures that must always show; `text`
 * is kept whole (up to 1500 characters) after them. Never split into
 * sentences: "e.g." and "Dr." are not sentence ends.
 */
export function accountWarning(a: {
  title: string
  text: string
  headline?: string
  fields?: Array<{ label: string; value: string }>
  url?: string | null
}): AlertInput {
  return {
    tone: 'warn',
    title: a.title,
    headline: a.headline ?? 'Needs your attention',
    fields: a.fields ?? [],
    detail: a.text,
    buttons: button('Open settings', a.url),
  }
}

/** The morning brief: counts only. */
export function briefAlert(s: BriefStats, keyword: string): AlertInput {
  const channels = Object.entries(s.byChannel)
    .filter(([, n]) => n > 0)
    .sort((x, y) => y[1] - x[1])
    .map(([c, n]) => `${CHANNEL_NAMES[c] ?? c} ${n}`)
    .join(' · ')
  return {
    tone: 'info',
    title: 'Daily brief',
    headline: dayLabel(s.date),
    fields: [
      { label: 'New chats', value: `${s.newChats}${channels ? ` (${channels})` : ''}` },
      { label: 'New leads', value: String(s.newLeads) },
      { label: 'Customer messages', value: String(s.customerMessages) },
      { label: 'Waiting for the team now', value: String(s.waitingNow) },
      { label: 'Unassigned open chats now', value: String(s.unassignedNow) },
    ],
    actions: [`Reply ${keyword} for details.`],
  }
}

/** Chats waiting for the team reached the account's line. */
export function waitingAlert(waiting: number, keyword: string, inboxUrl?: string | null): AlertInput {
  return {
    tone: 'warn',
    title: 'Chats are waiting',
    headline: `${waiting} ${waiting === 1 ? 'chat is' : 'chats are'} waiting for the team`,
    fields: [],
    actions: [`Reply ${keyword} for details.`],
    buttons: button('Open inbox', inboxUrl),
  }
}

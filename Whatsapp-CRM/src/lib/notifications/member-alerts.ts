/**
 * What a member's alerts are made of — pure, no database, no network.
 *
 * Every member can link their own Telegram (Settings → Members) and gets the
 * alerts for their own leads there; every alert is ALSO stored and shown in
 * the bell. The kinds below are the same list the database CHECKs
 * (migration 219), so a kind that is not here can never be stored.
 */

export const ALERT_KINDS = [
  'lead_assigned',
  'customer_wants_person',
  'callback_booked',
  'callback_cancelled',
  'callback_moved',
  'lead_ai_decision',
  'reminder',
  'system',
] as const
export type AlertKind = (typeof ALERT_KINDS)[number]

export const TELEGRAM_STATUSES = ['sent', 'not_linked', 'muted', 'failed', 'skipped'] as const
export type TelegramStatus = (typeof TELEGRAM_STATUSES)[number]

export function isAlertKind(v: unknown): v is AlertKind {
  return typeof v === 'string' && (ALERT_KINDS as readonly string[]).includes(v)
}

export interface KindInfo {
  label: string
  /** One short sentence: what switching it on means. */
  help: string
  /** A member can switch this kind off. "system" (test alerts, a reminder to link) cannot be. */
  mutable: boolean
}

export const KIND_INFO: Record<AlertKind, KindInfo> = {
  lead_assigned: { label: 'A lead is given to me', help: 'When a new lead lands on you.', mutable: true },
  customer_wants_person: { label: 'A customer asks for a person', help: 'When the AI hands a chat of yours over. Always urgent.', mutable: true },
  lead_ai_decision: { label: 'Lead AI needs my decision', help: 'When the Lead AI is unsure and asks you.', mutable: true },
  callback_booked: { label: 'A call-back is booked', help: 'When a customer books a time for you to call.', mutable: true },
  callback_cancelled: { label: 'A call-back is cancelled', help: 'When a booked call-back is cancelled.', mutable: true },
  callback_moved: { label: 'A call-back is moved', help: 'When a booked call-back gets a new time.', mutable: true },
  reminder: { label: 'Reminders', help: 'Follow-ups and tasks that are due.', mutable: true },
  system: { label: 'Messages from the CRM', help: 'Test alerts and notes from your admin.', mutable: false },
}

/** How the settings card groups the switches. */
export const KIND_GROUPS: Array<{ id: string; title: string; kinds: AlertKind[] }> = [
  { id: 'leads', title: 'Leads', kinds: ['lead_assigned', 'customer_wants_person', 'lead_ai_decision'] },
  { id: 'callbacks', title: 'Call-backs', kinds: ['callback_booked', 'callback_cancelled', 'callback_moved'] },
  { id: 'other', title: 'Other', kinds: ['reminder'] },
]

/**
 * The dedupe key of a "lead given to you" alert: one per assignment event (the id
 * recordAssignment returns), so the same lead handed to the same person twice alerts
 * twice. Without an event id (it could not be recorded) it falls back to one per lead.
 */
export function assignedAlertKey(leadId: string, eventId: string | null | undefined): string {
  return eventId ? `lead_assigned:${leadId}:${eventId}` : `lead_assigned:${leadId}`
}

/** Kinds that always count as urgent unless the caller says otherwise. */
export const URGENT_BY_DEFAULT: ReadonlySet<AlertKind> = new Set<AlertKind>(['customer_wants_person'])

/** Stored map ({ kind: false } for the kinds switched off) → a full on/off map. Anything odd means on. */
export function parseKinds(stored: unknown): Record<AlertKind, boolean> {
  const src = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {}
  const out = {} as Record<AlertKind, boolean>
  for (const k of ALERT_KINDS) out[k] = !(KIND_INFO[k].mutable && src[k] === false)
  return out
}

/** The full map → what is stored: only the kinds switched off. */
export function kindsToStored(map: Partial<Record<AlertKind, boolean>>): Record<string, false> {
  const out: Record<string, false> = {}
  for (const k of ALERT_KINDS) if (KIND_INFO[k].mutable && map[k] === false) out[k] = false
  return out
}

export function kindEnabled(stored: unknown, kind: AlertKind): boolean {
  return parseKinds(stored)[kind]
}

/** A path inside the app ("/leads/…") or null. Never an address, never a protocol-relative "//host". */
export function relativeLink(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (t.length === 0 || t.length > 300) return null
  if (!t.startsWith('/') || t.startsWith('//') || t.includes('\\')) return null
  if (/[\u0000-\u001f\u007f\s<>"']/.test(t)) return null
  return t
}

// Dates and times are set aside before masking and put back after: "2026-12-07 10:30" is not a number to hide.
const DATE_OR_TIME =
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?\b|\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g
// A number may be written in groups: "984 701 2345", "9847 012 345", "0484 2345678", "98 47 01 23 45",
// "91 9847 012345" (up to 5 groups, one space between). A longer run of small groups ("10 20 30 40 50 60")
// is a list, not a number, so the spaced form must not touch another digit group on either side.
const PHONE = /[+(]\d(?:[\d\s().-]{5,}\d)|\d(?:[\d().-]{8,}\d)|(?<!\d[ ]?)\d+(?: \d+){1,4}(?![ ]?\d)/g

/**
 * "+91 98470 12345" → "…2345". A run of 10 or more digits (dashes, dots and
 * brackets allowed inside; single spaces between up to 5 groups), or 8 or
 * more after a "+", is shortened. Dates and times are left alone.
 */
export function maskPhones(text: string): string {
  const kept: string[] = []
  const guarded = text.replace(DATE_OR_TIME, (m) => `\u0001${kept.push(m) - 1}\u0001`)
  const masked = guarded.replace(PHONE, (m) => {
    const digits = m.replace(/\D/g, '')
    return digits.length >= (m.startsWith('+') ? 8 : 10) ? `…${digits.slice(-4)}` : m
  })
  return masked.replace(/\u0001(\d+)\u0001/g, (_m, i) => kept[Number(i)] ?? '')
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Single-line, bounded text for a title or a body kept in the database. */
export function cleanLine(v: unknown, max: number): string {
  const t = String(v ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim()
  return Array.from(t).length > max ? `${Array.from(t).slice(0, Math.max(1, max - 1)).join('').trimEnd()}…` : t
}

export type LinkStatus = 'linked' | 'waiting' | 'expired' | 'not_linked'

export interface LinkRow {
  verified_at: Date | null
  code_hash: string | null
  code_expires_at: Date | null
}

/** linked: verified; waiting: a code that is still good; expired: a code that ran out; else not_linked. Pure. */
export function linkStatusOf(row: LinkRow | null | undefined, now: Date = new Date()): LinkStatus {
  if (!row) return 'not_linked'
  if (row.verified_at) return 'linked'
  if (row.code_hash && row.code_expires_at) return row.code_expires_at.getTime() > now.getTime() ? 'waiting' : 'expired'
  return 'not_linked'
}

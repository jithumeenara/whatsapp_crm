/**
 * Hours for customers (conversation-intelligence plan, S6): when the
 * business sees customers — OP timings, showroom hours, class hours. Not the
 * team's working hours (team-hours.ts): a hospital's OP can close at 1 PM
 * while staff answer chats until 8.
 *
 * Stored in the same shape as a member's rota (agents/working-hours.ts), so
 * the same tested clock code answers "open now?" and "opens when?". Pure.
 */

import { describeShift, isOnShift, nextOpening, parseWorkingHours, summariseWeek, validateWorkingHours, type WorkingHours } from '@/lib/agents/working-hours'

export function parseCustomerHours(raw: unknown): WorkingHours | null {
  if (!raw || validateWorkingHours(raw)) return null
  return parseWorkingHours(raw)
}

export interface CustomerHoursState {
  open: boolean
  /** "Mon–Sat 9:00 AM–1:00 PM · Sun off" */
  summary: string
  /** "today 9:00 AM", "tomorrow 9:00 AM", "Monday 9:00 AM"; null while open. */
  next: string | null
  /** "1:00 PM" while open. */
  closesAt: string | null
  /** Closed now and not opening again today — "today" is not possible. */
  closedRestOfToday: boolean
}

export function customerHoursState(hours: WorkingHours | null, now: Date = new Date()): CustomerHoursState | null {
  if (!hours) return null
  const open = isOnShift(hours, now)
  const next = open ? null : nextOpening(hours, now)
  const until = open ? /until (.+?)(?: ·|$)/.exec(describeShift(hours, now).label)?.[1] ?? null : null
  return {
    open,
    summary: summariseWeek(hours),
    next,
    closesAt: until,
    closedRestOfToday: !open && !(next ?? '').startsWith('today'),
  }
}

/** For the prompt: the hours, whether it is open right now, and the rule. */
export function customerHoursBlock(s: CustomerHoursState): string {
  const now = s.open
    ? `Open now${s.closesAt ? ` until ${s.closesAt}` : ''}.`
    : s.closedRestOfToday
      ? `Closed now, and for the rest of today. Opens again ${s.next ?? 'on the next working day'}.`
      : `Closed now. Opens ${s.next}.`
  return [
    'HOURS FOR CUSTOMERS (visits, appointments, consultations, service):',
    `- ${s.summary}`,
    `- ${now}`,
    '- Never agree to a visit, appointment or service outside these hours. If they ask for a time it is closed, say so and offer the next opening instead.',
    '- Anything urgent or unsafe follows the business rules for emergencies, whatever the hours.',
  ].join('\n')
}

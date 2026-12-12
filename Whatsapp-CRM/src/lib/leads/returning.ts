/**
 * Returning customers: a contact whose leads are all closed (won, lost or
 * closed) and who writes again.
 *
 * Seen live (ACSTI, Hospital, 2026-12-07): "December next training?" from
 * a contact with only closed leads got an answer and no lead — repeat
 * customers went unseen. AI lead detection now reads such a contact's
 * messages after the newest close (see ai-detect.ts); this file decides
 * when a contact counts as returning. Works for any business.
 */
import { humanDate } from '@/lib/ai/human-date'
import { outcomeOf, OUTCOME_LABEL, type LeadOutcome } from './outcome'

/** Messages this soon after a close ("thanks", "received") are not a new enquiry. */
export const RETURNING_GRACE_DAYS = 3

export interface LeadForReturning {
  id: string
  status: string
  converted_at: Date | null
  lost_at: Date | null
  lost_reason: string | null
  updated_at: Date
  /** From the status history (attachCloseTimes) for a lead closed with no outcome. */
  closed_at?: Date | null
}

export type ReturningState =
  | { kind: 'none' }
  | { kind: 'open' }
  | { kind: 'grace'; lead: LeadForReturning; closedAt: Date }
  | { kind: 'returning'; lead: LeadForReturning; closedAt: Date; outcome: LeadOutcome }

/** When a closed lead was closed: the recorded outcome time, else the
 *  status history, else (no history at all) its last change. */
function closedAtOf(l: LeadForReturning): Date {
  return l.converted_at ?? l.lost_at ?? l.closed_at ?? l.updated_at
}

export function returningState(leads: readonly LeadForReturning[], now: Date): ReturningState {
  if (leads.length === 0) return { kind: 'none' }
  if (leads.some((l) => l.status !== 'closed')) return { kind: 'open' }
  const newest = [...leads].sort((a, b) => closedAtOf(b).getTime() - closedAtOf(a).getTime())[0]
  const closedAt = closedAtOf(newest)
  if (now.getTime() - closedAt.getTime() < RETURNING_GRACE_DAYS * 86_400_000) {
    return { kind: 'grace', lead: newest, closedAt }
  }
  return { kind: 'returning', lead: newest, closedAt, outcome: outcomeOf(newest) ?? 'closed' }
}

/** The reason shown on the new lead: returning, the earlier outcome and date, then why. */
export function returningReason(
  state: Extract<ReturningState, { kind: 'returning' }>,
  reason: string,
  timeZone: string,
): string {
  const when = humanDate(state.closedAt, timeZone)
  const head = `Returning customer — earlier ${OUTCOME_LABEL[state.outcome]}${when ? ` (${when})` : ''}.`
  return reason ? `${head} ${reason}` : head
}

/** What the Leads list badge shows: the contact's newest earlier closed lead. */
export interface EarlierClosed { outcome: LeadOutcome; closed_at: string }

/**
 * For each listed lead, the newest closed lead of the same contact created
 * before it — computed, so leads that already exist get the badge too.
 */
export function earlierClosedFor(
  listed: readonly { id: string; contact_id: string | null; created_at: Date }[],
  closed: readonly (LeadForReturning & { contact_id: string | null; created_at: Date })[],
): Map<string, EarlierClosed> {
  const out = new Map<string, EarlierClosed>()
  for (const l of listed) {
    if (!l.contact_id) continue
    let best: (typeof closed)[number] | null = null
    for (const c of closed) {
      if (c.contact_id !== l.contact_id || c.id === l.id || c.status !== 'closed') continue
      if (c.created_at.getTime() >= l.created_at.getTime()) continue
      if (!best || closedAtOf(c).getTime() > closedAtOf(best).getTime()) best = c
    }
    if (best) out.set(l.id, { outcome: outcomeOf(best) ?? 'closed', closed_at: closedAtOf(best).toISOString() })
  }
  return out
}

import { prisma } from '@/lib/db'
import { BOOKING_NOTE_MARK, type WaitOutcome } from './wait-outcome-config'

// Everything without the database is in wait-outcome-config.ts (the browser
// builder imports that file, never this one).
export { WAIT_OUTCOMES, WAIT_OUTCOME_LABELS, WAIT_OUTCOME_HINTS, WAIT_OUTCOME_MIN_MS, WAIT_OUTCOME_MAX_MS, BOOKING_NOTE_MARK, isWaitOutcome, waitOutcomeDurationMs, readWaitOutcomes, waitOutcomeProblem, waitOutcomePollMs, readWaitOutcomeState } from './wait-outcome-config'
export type { WaitOutcome, WaitOutcomeConfig, WaitOutcomeState } from './wait-outcome-config'

/**
 * The first of the wanted outcomes that happened for this contact between
 * `since` and `until`, or null. Every query is scoped to the account and the
 * contact; a window of [since, until] keeps an old event (or one after the
 * deadline, seen late because a sweep ran late) from counting.
 */
export async function findOutcome(args: {
  accountId: string
  contactId: string
  outcomes: WaitOutcome[]
  since: Date
  until: Date
}): Promise<WaitOutcome | null> {
  const { accountId, contactId } = args
  const window = { gte: args.since, lte: args.until }
  for (const outcome of args.outcomes) {
    let hit: unknown = null
    switch (outcome) {
      case 'replied':
        hit = await prisma.message.findFirst({
          where: {
            sender_type: 'customer',
            deleted_at: null,
            created_at: window,
            conversation: { account_id: accountId, contact_id: contactId },
          },
          select: { id: true },
        })
        break
      case 'paid':
        // updated_at moves when the gateway confirms; status completed is
        // only ever written from a confirmed payment.
        hit = await prisma.whatsAppPayment.findFirst({
          where: { account_id: accountId, contact_id: contactId, status: 'completed', updated_at: window },
          select: { id: true },
        })
        break
      case 'registered': {
        hit = await prisma.lead.findFirst({
          where: { account_id: accountId, contact_id: contactId, converted_at: window },
          select: { id: true },
        })
        if (!hit) {
          hit = await prisma.dataRecord.findFirst({
            where: { account_id: accountId, contact_id: contactId, created_at: window },
            select: { id: true },
          })
        }
        break
      }
      case 'booked':
        hit = await prisma.followUp.findFirst({
          where: { account_id: accountId, contact_id: contactId, created_at: window, note: { contains: BOOKING_NOTE_MARK } },
          select: { id: true },
        })
        break
    }
    if (hit) return outcome
  }
  return null
}

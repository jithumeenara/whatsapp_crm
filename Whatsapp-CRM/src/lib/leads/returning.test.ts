import { describe, expect, it } from 'vitest'
import { returningState, returningReason, RETURNING_GRACE_DAYS } from './returning'

/**
 * Bug (ACSTI + Hospital, 2026-12-07, live): a contact whose leads were all
 * closed asked "December next training?" — the AI answered, no lead
 * appeared. Only a call-back request opened one. These pin when a closed
 * contact counts as returning.
 */
const now = new Date('2026-12-07T10:00:00Z')
const days = (n: number) => new Date(now.getTime() - n * 86_400_000)
const lead = (o: Partial<{ id: string; status: string; converted_at: Date | null; lost_at: Date | null; lost_reason: string | null; updated_at: Date; created_at: Date }>) => ({
  id: 'l1', status: 'closed', converted_at: null, lost_at: null, lost_reason: null, updated_at: days(40), created_at: days(50), ...o,
})

describe('returningState', () => {
  it('no lead at all is not returning', () => {
    expect(returningState([], now).kind).toBe('none')
  })

  it('any open lead means the contact is still being handled', () => {
    expect(returningState([lead({ status: 'closed' }), lead({ id: 'l2', status: 'follow_up' })], now).kind).toBe('open')
  })

  it('every lead closed long enough ago: returning, from the newest close', () => {
    const s = returningState([
      lead({ id: 'old', lost_reason: 'Not Interested', lost_at: days(60), updated_at: days(60) }),
      lead({ id: 'won', converted_at: days(10), updated_at: days(10) }),
    ], now)
    expect(s.kind).toBe('returning')
    if (s.kind !== 'returning') return
    expect(s.lead.id).toBe('won')
    expect(s.outcome).toBe('won')
    expect(s.closedAt.toISOString()).toBe(days(10).toISOString())
  })

  it(`closed within ${RETURNING_GRACE_DAYS} days is a grace period ("thanks", "ok")`, () => {
    expect(returningState([lead({ converted_at: days(1), updated_at: days(1) })], now).kind).toBe('grace')
  })
})

describe('returningReason', () => {
  it('says returning, the earlier outcome and when, then the model reason', () => {
    const s = returningState([lead({ lost_reason: 'Budget Issue', lost_at: new Date('2026-11-29T16:00:00Z'), updated_at: new Date('2026-11-29T16:00:00Z') })], now)
    if (s.kind !== 'returning') throw new Error(s.kind)
    expect(returningReason(s, 'Asked about the December batch.', 'Asia/Kolkata')).toBe(
      'Returning customer — earlier Lost (29 November 2026). Asked about the December batch.',
    )
  })
})

describe('earlierClosedFor (the Leads list "Returning" badge)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 10, n))
  const closedWon = { id: 'old', contact_id: 'c1', status: 'closed', created_at: day(1), converted_at: day(5), lost_at: null, lost_reason: null, updated_at: day(5) }
  const closedLost = { ...closedWon, id: 'older', created_at: day(0), converted_at: null, lost_at: day(2), lost_reason: 'price', updated_at: day(2) }

  it('marks a lead whose contact has an earlier closed lead, with the newest earlier outcome', async () => {
    const { earlierClosedFor } = await import('./returning')
    const out = earlierClosedFor([{ id: 'new', contact_id: 'c1', created_at: day(20) }], [closedWon, closedLost])
    expect(out.get('new')).toEqual({ outcome: 'won', closed_at: day(5).toISOString() })
  })

  it('never marks a lead by itself or by a later lead, nor another contact', async () => {
    const { earlierClosedFor } = await import('./returning')
    const out = earlierClosedFor(
      [{ id: 'old', contact_id: 'c1', created_at: day(1) }, { id: 'x', contact_id: 'c2', created_at: day(20) }],
      [closedWon],
    )
    expect(out.size).toBe(0)
  })
})

/**
 * Review finding (2026-12-07): a lead closed with no outcome took updated_at
 * as its close time, so any later edit restarted the 3-day grace and hid
 * the customer's messages before the edit. The status history (the newest
 * stage_change activity) is the close time.
 */
describe('close time of a lead closed with no outcome', () => {
  it('comes from the status history, not the last edit', async () => {
    const { returningState } = await import('./returning')
    const closedOn = new Date('2026-11-01T10:00:00Z')
    const editedOn = new Date('2026-12-11T10:00:00Z')
    const lead = { id: 'x', status: 'closed', converted_at: null, lost_at: null, lost_reason: null, updated_at: editedOn, closed_at: closedOn }
    const s = returningState([lead], new Date('2026-12-12T10:00:00Z'))
    expect(s.kind).toBe('returning')
    if (s.kind === 'returning') expect(s.closedAt.toISOString()).toBe(closedOn.toISOString())
  })
})

describe('attachCloseTimes', () => {
  it('reads the newest stage change of closed leads without an outcome, in this account only', async () => {
    const { attachCloseTimes } = await import('./close-time')
    let where: Record<string, unknown> | null = null
    const db = {
      leadActivity: {
        groupBy: async (a: { where: Record<string, unknown> }) => {
          where = a.where
          return [{ lead_id: 'x', _max: { created_at: new Date('2026-11-01T10:00:00Z') } }]
        },
      },
    }
    const leads: import('./returning').LeadForReturning[] = [
      { id: 'x', status: 'closed', converted_at: null, lost_at: null, lost_reason: null, updated_at: new Date('2026-12-11T10:00:00Z') },
      { id: 'won', status: 'closed', converted_at: new Date('2026-10-01T10:00:00Z'), lost_at: null, lost_reason: null, updated_at: new Date('2026-12-11T10:00:00Z') },
    ]
    const out = await attachCloseTimes(db as never, 'acc', leads)
    expect(where).toMatchObject({ account_id: 'acc', lead_id: { in: ['x'] }, type: 'stage_change' })
    expect(out.find((l) => l.id === 'x')?.closed_at?.toISOString()).toBe('2026-11-01T10:00:00.000Z')
  })
})

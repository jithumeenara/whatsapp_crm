import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7d-3: a payment link from the Lead AI card was paid -> a note on the lead, the lead's owner told,
// and a one-click "Mark won" on the card. Never won automatically.
const h = vi.hoisted(() => ({
  payment: { id: 'p1', account_id: 'acc', amount: 85000, reference_id: 'wa-1', status: 'completed' } as Record<string, unknown> | null,
  card: { id: 'card1', lead_id: 'l1', payload: { amount: 85000, description: 'GNM nursing fee', payment_id: 'p1' } } as Record<string, unknown> | null,
  lead: { id: 'l1', title: 'Anu', status: 'new', converted_at: null, contact_id: 'ct1', assigned_to: 'u1' } as Record<string, unknown> | null,
  claim: vi.fn(),
  activities: [] as Array<Record<string, unknown>>,
  cardUpdates: [] as Array<Record<string, unknown>>,
  notify: vi.fn(async (_a: { userId: string; body?: string }) => ({ stored: true, telegram: 'skipped' })),
  cardWhere: null as Record<string, unknown> | null,
  admins: [{ user_id: 'boss' }],
  mode: 'assist',
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    whatsAppPayment: { findFirst: () => Promise.resolve(h.payment) },
    leadAgentAction: {
      findFirst: (a: { where: Record<string, unknown> }) => { h.cardWhere = a.where; return Promise.resolve(h.card) },
      updateMany: (a: Record<string, unknown>) => { h.cardUpdates.push(a); return Promise.resolve({ count: 1 }) },
    },
    lead: { findFirst: () => Promise.resolve(h.lead) },
    leadActivity: { create: (a: { data: Record<string, unknown> }) => { h.activities.push(a.data); return Promise.resolve({}) } },
    profile: { findMany: () => Promise.resolve(h.admins) },
  },
}))
vi.mock('./store', () => ({ claimAction: h.claim, getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: h.notify }))

import { onPaymentCompleted, MARK_WON_ACTION } from './paid'

beforeEach(() => {
  h.payment = { id: 'p1', account_id: 'acc', amount: 85000, reference_id: 'wa-1', status: 'completed' }
  h.card = { id: 'card1', lead_id: 'l1', payload: { amount: 85000, description: 'GNM nursing fee', payment_id: 'p1' } }
  h.lead = { id: 'l1', title: 'Anu', status: 'new', converted_at: null, contact_id: 'ct1', assigned_to: 'u1' }
  h.claim.mockReset(); h.claim.mockImplementation(async () => 'mw1')
  h.activities = []; h.cardUpdates = []; h.notify.mockReset(); h.notify.mockImplementation(async (_a: { userId: string; body?: string }) => ({ stored: true, telegram: 'skipped' })); h.admins = [{ user_id: 'boss' }]; h.mode = 'assist'
})

describe('a Lead AI payment link was paid', () => {
  it('open lead: a Mark won suggestion, a note on the lead, the owner told, the card marked paid', async () => {
    await onPaymentCompleted('p1')
    // The card is found by the payment it sent, in the payment's own account.
    expect(h.cardWhere).toMatchObject({ account_id: 'acc', action: 'payment_link', status: 'sent', payload: { path: ['payment_id'], equals: 'p1' } })
    expect(h.claim).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc', leadId: 'l1', action: MARK_WON_ACTION, status: 'suggested', dedupe: 'p1',
      payload: expect.objectContaining({ payment_id: 'p1', amount: 85000, card_id: 'card1' }),
    }))
    expect(h.claim.mock.calls[0][0].reason).toMatch(/₹85,000/)
    expect(h.activities[0]).toMatchObject({ account_id: 'acc', lead_id: 'l1', type: 'note', title: 'Payment received: ₹85,000' })
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc', userId: 'u1', kind: 'lead_ai_decision', link: '/leads/l1', dedupeKey: 'payment_paid:p1' }))
    expect(h.cardUpdates.at(-1)).toMatchObject({ where: { id: 'card1', account_id: 'acc' }, data: { payload: expect.objectContaining({ paid: true }) } })
  })

  it('never marks the lead won by itself', async () => {
    await onPaymentCompleted('p1')
    expect(JSON.stringify(h.cardUpdates)).not.toMatch(/converted_at/)
  })

  it('a lead already won: a note and the owner told, no Mark won to do', async () => {
    h.lead = { ...h.lead!, status: 'closed', converted_at: new Date() }
    await onPaymentCompleted('p1')
    expect(h.claim).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }))
    expect(h.activities).toHaveLength(1)
    expect(h.notify).toHaveBeenCalled()
  })

  it('nobody owns the lead: the owners and admins are told', async () => {
    h.lead = { ...h.lead!, assigned_to: null }
    await onPaymentCompleted('p1')
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'boss' }))
  })

  it('told once: a second report of the same payment does nothing more', async () => {
    h.claim.mockImplementation(async () => null)
    await onPaymentCompleted('p1')
    expect(h.activities).toEqual([])
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('a payment not sent from a Lead AI card, or not completed: nothing', async () => {
    h.card = null
    await onPaymentCompleted('p1')
    h.card = { id: 'card1', lead_id: 'l1', payload: {} }
    h.payment = { ...h.payment!, status: 'pending' }
    await onPaymentCompleted('p1')
    expect(h.claim).not.toHaveBeenCalled()
    expect(h.activities).toEqual([])
  })

  it('never throws: a failure only loses the note', async () => {
    h.claim.mockImplementation(async () => { throw new Error('db down') })
    await expect(onPaymentCompleted('p1')).resolves.toBeUndefined()
  })

  it('once per payment on any day: the claim key is fixed, not the date', async () => {
    await onPaymentCompleted('p1')
    expect(h.claim).toHaveBeenCalledWith(expect.objectContaining({ dayKey: 'paid', dedupe: 'p1' }))
  })

  it('a lead closed as lost: said plainly in the suggestion', async () => {
    h.lead = { ...h.lead!, status: 'closed', lost_at: new Date() }
    await onPaymentCompleted('p1')
    expect(h.claim.mock.calls[0][0].reason).toMatch(/closed as lost/)
  })

  it('Lead AI switched off: the note and the owner told, but no Mark won to ask for', async () => {
    h.mode = 'off'
    await onPaymentCompleted('p1')
    expect(h.claim).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }))
    expect(h.notify.mock.calls[0][0].body).not.toMatch(/Mark the lead won/)
  })

  it('the owner could not be told (no longer a member): the owners and admins are told', async () => {
    h.notify.mockImplementation(async (a: { userId: string }) => ({ stored: a.userId !== 'u1', telegram: 'skipped' }))
    await onPaymentCompleted('p1')
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'boss' }))
  })
})

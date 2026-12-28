import { describe, expect, it, vi } from 'vitest'

// Step 7d-3: a customer who pays in the moment before the card is marked sent is still noticed.
const h = vi.hoisted(() => ({
  paid: vi.fn(async () => {}),
  status: 'completed',
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve({
        id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'payment_link', status: 'draft', reason: 'x', created_at: new Date(Date.now() - 60_000),
        payload: { amount: 500, description: 'Fee', channel: 'whatsapp', conversation_id: 'c1' },
      }),
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    leadAgentOffer: { findFirst: () => Promise.resolve(null) },
    lead: { findFirst: () => Promise.resolve({ id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1' }) },
    conversation: { findFirst: () => Promise.resolve({ id: 'c1', contact: { id: 'ct1', phone: '919800000000', name: 'Anu' } }) },
    // The "already sent in this chat" check has created_at; the after-send check asks by id.
    whatsAppPayment: { findFirst: (a: { where: Record<string, unknown> }) => Promise.resolve(a.where.created_at ? null : { status: h.status }) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('./scope', () => ({ chatBelongsToSomeoneElse: () => Promise.resolve(false) }))
vi.mock('./paid', () => ({ onPaymentCompleted: h.paid }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: { conversationId: 'c1' } }),
  buildDeps: () => Promise.resolve({
    sendFacts: () => Promise.resolve({ windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false }),
    timeline: () => Promise.resolve(),
  }),
}))
vi.mock('@/lib/payments/send-request', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/send-request')>()),
  sendPaymentRequest: async () => ({ ok: true, referenceId: 'wa-1', paymentId: 'p1', messageId: 'm1', gateway: 'phonepe' }),
}))

import { approvePayment } from './decide'

describe('paid before the card was marked sent', () => {
  it('already completed: the paid follow-up runs for that payment', async () => {
    await approvePayment('acc', 'a1', { userId: 'me', role: 'owner' }, null)
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).toHaveBeenCalledWith('p1')
  })
  it('still pending: nothing now (the payment report will do it)', async () => {
    h.paid.mockClear(); h.status = 'pending'
    await approvePayment('acc', 'a1', { userId: 'me', role: 'owner' }, null)
    await new Promise((r) => setTimeout(r, 20))
    expect(h.paid).not.toHaveBeenCalled()
  })
})

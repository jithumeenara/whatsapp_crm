import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Step 7d-2: staff check and send the payment link the agent suggested. The amount may be changed; it is checked on the server. */
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  claimCount: 1,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  conversation: { id: 'c1', contact_id: 'ct1', contact: { id: 'ct1', phone: '919800000000', name: 'Anu' } } as Record<string, unknown> | null,
  earlierPayment: null as Record<string, unknown> | null,
  facts: { windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false, lastSender: 'customer', channel: 'whatsapp' } as Record<string, unknown>,
  send: vi.fn(),
  timeline: vi.fn(async () => {}),
  convWhere: null as Record<string, unknown> | null,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve(h.action),
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        h.updates.push(a)
        return Promise.resolve({ count: a.data.status === 'approved' ? h.claimCount : 1 })
      },
    },
    leadAgentOffer: { findFirst: () => Promise.resolve(null) },
    lead: { findFirst: () => Promise.resolve({ id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1' }) },
    conversation: { findFirst: (a: { where: Record<string, unknown> }) => { h.convWhere = a.where; return Promise.resolve(h.conversation) } },
    whatsAppPayment: { findFirst: () => Promise.resolve(h.earlierPayment) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: null, templateLanguage: null }) }))
vi.mock('./scope', () => ({ chatBelongsToSomeoneElse: () => Promise.resolve(false) }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: { conversationId: 'c1' } }),
  buildDeps: () => Promise.resolve({
    sendFacts: () => Promise.resolve({ ...h.facts }),
    send: vi.fn(),
    timeline: h.timeline,
  }),
}))
vi.mock('@/lib/payments/send-request', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/send-request')>()),
  sendPaymentRequest: h.send,
}))

import { approvePayment, approveDraft } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
const card = (p: Record<string, unknown> = {}) => ({
  id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'payment_link', status: 'draft', reason: 'x', created_at: new Date(Date.now() - 600_000),
  payload: { amount: 85000, currency: 'INR', description: 'GNM nursing fee', source: { type: 'knowledge', label: 'Fees' }, channel: 'whatsapp', conversation_id: 'c1', ...p },
})
const lastUpdate = () => h.updates.at(-1)?.data

beforeEach(() => {
  h.action = card(); h.claimCount = 1; h.updates = []; h.earlierPayment = null
  h.conversation = { id: 'c1', contact_id: 'ct1', contact: { id: 'ct1', phone: '919800000000', name: 'Anu' } }
  h.facts = { windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false, lastSender: 'customer', channel: 'whatsapp' }
  h.send.mockReset(); h.send.mockImplementation(async () => ({ ok: true, referenceId: 'wa-1', paymentId: 'p1', messageId: 'wamid.1', gateway: 'phonepe' }))
})

describe('approving a payment link', () => {
  it('unchanged: the shown amount goes to the shown chat, and the card records the payment', async () => {
    const r = await approvePayment('acc', 'a1', agent, null)
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc', userId: 'me', conversationId: 'c1', amount: 85000, description: 'GNM nursing fee',
      contact: { id: 'ct1', phone: '919800000000', name: 'Anu' },
    }))
    // The chat is loaded with the account and the lead's own contact.
    expect(h.convWhere).toMatchObject({ id: 'c1', account_id: 'acc', contact_id: 'ct1' })
    expect(lastUpdate()).toMatchObject({ status: 'sent', payload: expect.objectContaining({ amount: 85000, reference_id: 'wa-1', payment_id: 'p1', edited_amount: false }) })
    expect(r).toMatchObject({ sent: true, referenceId: 'wa-1' })
  })

  it('a changed amount is what goes out, and is recorded as changed', async () => {
    await approvePayment('acc', 'a1', agent, 1200.5)
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ amount: 1200.5 }))
    expect(lastUpdate()).toMatchObject({ status: 'sent', payload: expect.objectContaining({ amount: 1200.5, edited_amount: true }) })
  })

  it('a bad amount is refused before anything is claimed', async () => {
    for (const bad of [0, -5, 12.345, 1e12, Number.NaN, Number.POSITIVE_INFINITY, '500' as unknown as number]) {
      h.updates = []
      const err = await approvePayment('acc', 'a1', agent, bad).catch((e) => e)
      expect(err.status).toBe(400)
      expect(h.updates).toEqual([])
    }
    expect(h.send).not.toHaveBeenCalled()
  })

  it('not a payment card: refused; and a payment card is not a message draft', async () => {
    h.action = { ...card(), action: 'draft_message' }
    expect((await approvePayment('acc', 'a1', agent, null).catch((e) => e)).status).toBe(400)
    h.action = card()
    expect((await approveDraft('acc', 'a1', agent).catch((e) => e)).status).toBe(400)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('twice is once: a card somebody already decided is not sent again', async () => {
    h.claimCount = 0
    const err = await approvePayment('acc', 'a1', agent, null).catch((e) => e)
    expect(err.status).toBe(409)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('the gateway or WhatsApp refuses: the card is a draft again, with the reason', async () => {
    h.send.mockImplementation(async () => ({ ok: false, status: 502, error: 'Could not reach PhonePe.' }))
    const err = await approvePayment('acc', 'a1', agent, null).catch((e) => e)
    expect(err.status).toBe(502)
    expect(err.message).toMatch(/PhonePe/)
    expect(lastUpdate()).toMatchObject({ status: 'draft' })
  })

  it('a payment request already went out in this chat since the card was made: refused, nothing sent', async () => {
    h.earlierPayment = { id: 'p0' }
    const err = await approvePayment('acc', 'a1', agent, null).catch((e) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/already/i)
    expect(h.send).not.toHaveBeenCalled()
    expect(lastUpdate()).toMatchObject({ status: 'draft' })
  })

  it('stop, do-not-disturb or a closed 24-hour window: refused, nothing sent', async () => {
    for (const f of [{ optInStatus: 'opted_out' }, { doNotDisturb: true }, { windowOpen: false }]) {
      h.facts = { windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false, lastSender: 'customer', channel: 'whatsapp', ...f }
      const err = await approvePayment('acc', 'a1', agent, null).catch((e) => e)
      expect(err.status).toBe(409)
    }
    expect(h.send).not.toHaveBeenCalled()
  })

  it('a chat that is not this lead\u2019s customer, or not WhatsApp: refused, nothing sent', async () => {
    h.conversation = null
    expect((await approvePayment('acc', 'a1', agent, null).catch((e) => e)).status).toBe(409)
    h.conversation = { id: 'c1', contact_id: 'ct1', contact: { id: 'ct1', phone: '919800000000', name: 'Anu' } }
    h.action = card({ channel: 'instagram' })
    expect((await approvePayment('acc', 'a1', agent, null).catch((e) => e)).status).toBe(409)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('an agent sends only in a chat assigned to them (as in the Inbox); a supervisor in any chat of the account', async () => {
    await approvePayment('acc', 'a1', agent, null)
    expect(h.convWhere).toMatchObject({ assigned_agent_id: 'me' })
    await approvePayment('acc', 'a1', { userId: 'boss', role: 'supervisor' as const }, null)
    expect(h.convWhere).not.toHaveProperty('assigned_agent_id')
  })

  it('a failed send keeps the card own reason (the error goes to the person who pressed Send)', async () => {
    h.send.mockImplementation(async () => ({ ok: false, status: 502, error: 'raw gateway text' }))
    await approvePayment('acc', 'a1', agent, null).catch(() => {})
    expect(lastUpdate()).toMatchObject({ status: 'draft' })
    expect(lastUpdate()).not.toHaveProperty('reason')
  })
})

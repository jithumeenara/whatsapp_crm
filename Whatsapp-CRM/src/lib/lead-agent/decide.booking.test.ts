import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Step 7d-1: a draft offering free times is not approved unchanged once one of those times has passed. */
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  send: vi.fn(async () => {}),
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  lastSender: 'customer' as string,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve(h.action),
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 1 }) },
    },
    leadAgentOffer: { findFirst: () => Promise.resolve(null) },
    lead: { findFirst: () => Promise.resolve({ id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1' }) },
    conversation: { findFirst: () => Promise.resolve(null) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: null, templateLanguage: null }) }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: { conversationId: 'c1' } }),
  buildDeps: () => Promise.resolve({
    sendFacts: () => Promise.resolve({ windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false, lastSender: h.lastSender }),
    send: h.send,
    timeline: () => Promise.resolve(),
  }),
}))

import { approveDraft } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString()
const draft = (slots: Array<{ start: string; label: string }>) => ({
  text: 'Would you like to visit?\n\n1. Mon\n2. Tue', kind: 'text', channel: 'whatsapp', conversation_id: 'c1', booking_slots: slots,
})

beforeEach(() => {
  h.send.mockReset(); h.send.mockImplementation(async () => {}); h.updates = []; h.lastSender = 'customer'
})

describe('approving a draft with free times', () => {
  it('all times still ahead: sent', async () => {
    h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'x', payload: draft([{ start: at(5), label: 'Mon' }, { start: at(30), label: 'Tue' }]) }
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalled()
  })

  it('a time has passed and the text is unchanged: refused before anything is claimed', async () => {
    h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'x', payload: draft([{ start: at(-1), label: 'Mon' }, { start: at(30), label: 'Tue' }]) }
    const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/time/i)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates).toEqual([])
  })

  it('a booking reply when somebody has already answered the customer: refused, kept as a draft, nothing sent', async () => {
    h.lastSender = 'agent'
    h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'x', payload: { ...draft([{ start: at(30), label: 'Tue' }]), booking_reply: true } }
    const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/already replied/i)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates.at(-1)?.data).toMatchObject({ status: 'draft' })
  })

  it('a booking reply with the customer still waiting: sent', async () => {
    h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'x', payload: { ...draft([{ start: at(30), label: 'Tue' }]), booking_reply: true } }
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalled()
  })

  it('a time has passed but the staff member rewrote the message: their text is sent', async () => {
    h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'x', payload: draft([{ start: at(-1), label: 'Mon' }]) }
    await approveDraft('acc', 'a1', agent, 'Would you like to visit on Friday morning?')
    expect(h.send).toHaveBeenCalledWith('text', 'Would you like to visit on Friday morning?')
  })
})

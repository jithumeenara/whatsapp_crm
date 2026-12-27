import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Step 7a: a win-back message is approved like any draft, but never once its offer has ended. */
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  offer: null as { status: string; ends_at: Date } | null,
  offerWhere: [] as unknown[],
  offerFails: false,
  endAfterFirst: false,
  send: vi.fn(async () => {}),
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve(h.action),
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 1 }) },
    },
    leadAgentOffer: {
      findFirst: (a: unknown) => {
        h.offerWhere.push(a)
        if (h.offerFails) return Promise.reject(new Error('db down'))
        const o = h.offer
        if (h.endAfterFirst) h.offer = { status: 'ended', ends_at: new Date(Date.now() + 86_400_000) }
        return Promise.resolve(o)
      },
    },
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
    sendFacts: () => Promise.resolve({ windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false }),
    send: h.send,
    timeline: () => Promise.resolve(),
  }),
}))

import { approveDraft } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
const winBack = { text: 'Hi Anu,\n\nRs 2,000 off until 31 Jan.', kind: 'text', channel: 'whatsapp', conversation_id: 'c1', win_back_offer_id: 'o1' }

beforeEach(() => {
  h.send.mockReset(); h.send.mockImplementation(async () => {}); h.updates = []; h.offerWhere = []; h.offerFails = false; h.endAfterFirst = false
  h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'Lost', payload: winBack }
  h.offer = { status: 'active', ends_at: new Date(Date.now() + 86_400_000) }
})

describe('approving a win-back message', () => {
  it('a running offer: sent as an ordinary draft', async () => {
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledWith('text', winBack.text)
    expect(h.offerWhere[0]).toMatchObject({ where: { id: 'o1', account_id: 'acc' } })
  })
  it.each([
    ['ended by the owner', { status: 'ended', ends_at: new Date(Date.now() + 86_400_000) }],
    ['past its date (the sweep has not ended it yet)', { status: 'active', ends_at: new Date(Date.now() - 1000) }],
    ['gone (another account, or removed)', null],
  ])('an offer %s: refused, nothing sent, and the draft is closed as skipped (checked after the claim)', async (_n, offer) => {
    h.offer = offer
    const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/offer has ended/i)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates[0]).toMatchObject({ where: { status: 'draft' }, data: { status: 'approved' } })
    expect(h.updates[1]).toMatchObject({ where: { id: 'a1', account_id: 'acc', status: 'approved' }, data: { status: 'skipped' } })
  })
  it('the offer cannot be read (database hiccup): the draft goes back to a draft, never stuck as approved', async () => {
    h.offerFails = true
    const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
    expect(err.status).toBe(502)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.updates.at(-1)).toMatchObject({ where: { status: 'approved' }, data: { status: 'draft' } })
  })
  it('the send fails and the offer ended meanwhile: closed as skipped, not left as a draft after its offer', async () => {
    h.endAfterFirst = true
    h.send.mockImplementation(async () => { throw new Error('meta down') })
    await approveDraft('acc', 'a1', agent).catch(() => null)
    expect(h.updates.at(-1)).toMatchObject({ where: { status: 'approved' }, data: { status: 'skipped' } })
  })
  it('an ordinary draft never reads offers', async () => {
    h.action = { ...h.action!, payload: { text: 'Hi', kind: 'text', channel: 'whatsapp', conversation_id: 'c1' } }
    await approveDraft('acc', 'a1', agent)
    expect(h.offerWhere).toHaveLength(0)
    expect(h.send).toHaveBeenCalled()
  })
})

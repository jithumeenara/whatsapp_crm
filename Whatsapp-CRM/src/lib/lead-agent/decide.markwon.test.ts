import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7d-3: "Mark won" on the card. The lead is won through the lead page's own route (the close dialog's
// path); this only closes the suggestion, and only when the lead really is won.
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  lead: { id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1', status: 'closed', converted_at: new Date() } as Record<string, unknown>,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve(h.action),
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 1 }) },
    },
    lead: { findFirst: () => Promise.resolve(h.lead) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('./scope', () => ({ chatBelongsToSomeoneElse: () => Promise.resolve(false) }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: { conversationId: 'c1' } }),
  buildDeps: () => Promise.resolve({ timeline: () => Promise.resolve(), setScore: vi.fn(), assign: vi.fn() }),
}))

import { applySuggestion } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
beforeEach(() => {
  h.action = { id: 'm1', account_id: 'acc', lead_id: 'l1', action: 'mark_won', status: 'suggested', reason: 'Paid ₹500', payload: { payment_id: 'p1' } }
  h.lead = { id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1', status: 'closed', converted_at: new Date() }
  h.updates = []
})

describe('Mark won after a payment', () => {
  it('the lead is won: the suggestion is done', async () => {
    expect(await applySuggestion('acc', 'm1', agent)).toEqual({ done: 'Marked won.' })
    expect(h.updates.at(-1)?.data).toMatchObject({ status: 'done' })
  })

  it('the lead is not won: refused with its own status (412, not a 409 conflict), and the suggestion stays to do', async () => {
    h.lead = { ...h.lead, status: 'new', converted_at: null }
    const err = await applySuggestion('acc', 'm1', agent).catch((e) => e)
    expect(err.status).toBe(412)
    expect(h.updates.at(-1)?.data).toMatchObject({ status: 'suggested' })
  })

  it('never marks the lead won itself', async () => {
    h.lead = { ...h.lead, status: 'new', converted_at: null }
    await applySuggestion('acc', 'm1', agent).catch(() => {})
    expect(JSON.stringify(h.updates)).not.toMatch(/converted_at/)
  })
})

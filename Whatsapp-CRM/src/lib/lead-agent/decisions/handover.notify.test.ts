/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * After a lead is handed to a person, they get exactly ONE message: through
 * notifyMember (their own Telegram, the bell, push). Only when their own
 * Telegram did not deliver does the older Admin Chat brief go.
 */
const h = vi.hoisted(() => ({ notified: [] as any[], telegram: 'sent' as string, briefs: 0, pushes: 0 }))

vi.mock('@/lib/db', () => ({
  prisma: {
    profile: { findFirst: async () => ({ full_name: 'Anu Kumar' }) },
    contact: { findFirst: async () => ({ name: 'Ravi Nair' }) },
  },
}))
vi.mock('@/lib/agents/assign', () => ({ recordAssignment: async () => {} }))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: async () => true }))
vi.mock('../routing', () => ({ isAssignableMember: async () => true }))
vi.mock('../deps', () => ({ firstNameOf: (n: string | null | undefined) => (n ?? '').split(' ')[0] || null }))
vi.mock('./ai-calls', () => ({ briefFor: async () => ({ lines: ['Wants the evening batch', 'Asked about fees', 'Speaks Malayalam'] }) }))
vi.mock('./lead-context', () => ({
  loadLeadContext: async () => ({
    lead: { contact_id: 'c1' },
    chat: { rows: [], conversationId: '33333333-3333-4333-8333-333333333333' },
    deps: { timeline: async () => {}, sendFacts: async () => ({}), send: async () => {} },
  }),
}))
vi.mock('./text', () => ({ detectHandoverLanguage: () => 'en', handoverMessage: () => 'hi' }))
vi.mock('./send-rules', () => ({ textSendBlock: () => 'blocked' }))
vi.mock('./brief-send', () => ({ sendBriefToAgent: async () => { h.briefs += 1 } }))
vi.mock('@/lib/push', () => ({ sendPushToUser: async () => { h.pushes += 1 } }))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: async (a: any) => { h.notified.push(a); return { stored: true, telegram: h.telegram } },
}))

import { handOverLead } from './handover'

const args = { accountId: 'acc', leadId: 'lead-1', toUserId: 'u1', decidedBy: 'owner', tellCustomer: false }

beforeEach(() => {
  h.notified = []
  h.telegram = 'sent'
  h.briefs = 0
  h.pushes = 0
})

describe('handing a lead over tells the agent once', () => {
  it('through notifyMember, with a link to the lead; no separate push or brief when Telegram delivered', async () => {
    const r = await handOverLead(args)
    expect(r.assigned).toBe(true)
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toMatchObject({ accountId: 'acc', userId: 'u1', kind: 'lead_assigned', link: '/leads/lead-1', leadId: 'lead-1', dedupeKey: 'lead_assigned:lead-1' })
    expect(h.briefs).toBe(0)
    expect(h.pushes).toBe(0)
  })

  it('when the agent has no linked Telegram, the older Admin Chat brief still goes (and the bell/push came from notifyMember)', async () => {
    h.telegram = 'not_linked'
    await handOverLead(args)
    expect(h.notified).toHaveLength(1)
    expect(h.briefs).toBe(1)
    expect(h.pushes).toBe(0)
  })
})

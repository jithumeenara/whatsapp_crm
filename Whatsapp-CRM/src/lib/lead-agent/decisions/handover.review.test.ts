/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Step 1c review:
 *  A2  the same lead handed to the same agent a second time (after it moved away and back)
 *      was a duplicate of the first alert and was dropped; the key is per assignment event.
 *  A3b the older Admin Chat brief is a fallback for "no Telegram linked" or "no bot" only:
 *      not for a member who muted the alert, and not for a duplicate that was skipped.
 *  Reassigning a lead to someone else tells them through notifyMember too (bell + Telegram + push).
 */
const h = vi.hoisted(() => ({
  notified: [] as any[],
  result: { stored: true, telegram: 'sent' } as { stored: boolean; telegram: string },
  briefs: 0,
  pushes: 0,
  eventNo: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    profile: { findFirst: async () => ({ full_name: 'Anu Kumar' }) },
    contact: { findFirst: async () => ({ name: 'Ravi Nair' }) },
    lead: { updateMany: async () => ({ count: 1 }) },
  },
}))
vi.mock('@/lib/agents/assign', () => ({ recordAssignment: async () => `evt-${++h.eventNo}` }))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: async () => true }))
vi.mock('../routing', () => ({ isAssignableMember: async () => true }))
vi.mock('../deps', () => ({ firstNameOf: (n: string | null | undefined) => (n ?? '').split(' ')[0] || null }))
vi.mock('./ai-calls', () => ({ briefFor: async () => ({ lines: ['Wants the evening batch', 'Asked about fees'] }) }))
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
  notifyMember: async (a: any) => { h.notified.push(a); return h.result },
}))

import { handOverLead } from './handover'
import { reassignLead } from './reassign'

const args = { accountId: 'acc', leadId: 'lead-1', toUserId: 'u1', decidedBy: 'owner', tellCustomer: false }

beforeEach(() => {
  h.notified = []
  h.result = { stored: true, telegram: 'sent' }
  h.briefs = 0
  h.pushes = 0
  h.eventNo = 0
})

describe('A2: one alert per assignment, not one per lead', () => {
  it('the same lead given to the same agent twice alerts twice', async () => {
    await handOverLead(args)
    await handOverLead(args)
    expect(h.notified).toHaveLength(2)
    expect(h.notified[0].dedupeKey).not.toBe(h.notified[1].dedupeKey)
    expect(h.notified[0].dedupeKey).toBe('lead_assigned:lead-1:evt-1')
    expect(h.notified[1].dedupeKey).toBe('lead_assigned:lead-1:evt-2')
  })
})

describe('A3b: when the older Admin Chat brief goes', () => {
  it('not linked on Telegram: it goes', async () => {
    h.result = { stored: true, telegram: 'not_linked' }
    await handOverLead(args)
    expect(h.briefs).toBe(1)
  })
  it('no Telegram bot at all (stored, nothing sent): it goes', async () => {
    h.result = { stored: true, telegram: 'skipped' }
    await handOverLead(args)
    expect(h.briefs).toBe(1)
  })
  it('the member muted this alert or is in quiet hours: it does not', async () => {
    h.result = { stored: true, telegram: 'muted' }
    await handOverLead(args)
    expect(h.briefs).toBe(0)
  })
  it('a duplicate that was skipped (nothing stored): it does not', async () => {
    h.result = { stored: false, telegram: 'skipped' }
    await handOverLead(args)
    expect(h.briefs).toBe(0)
  })
})

describe('reassigning a lead tells the new owner through notifyMember', () => {
  it('stored, with a link and a key per move; no separate push', async () => {
    const r = await reassignLead({ accountId: 'acc', leadId: 'lead-1', fromUserId: 'u0', toUserId: 'u1', decidedBy: 'owner' })
    expect(r.assigned).toBe(true)
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toMatchObject({ accountId: 'acc', userId: 'u1', kind: 'lead_assigned', link: '/leads/lead-1', leadId: 'lead-1', dedupeKey: 'lead_assigned:lead-1:evt-1' })
    expect(h.pushes).toBe(0)
  })
})

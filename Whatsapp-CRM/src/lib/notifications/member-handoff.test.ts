/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A } from './testkit'

const h = vi.hoisted(() => ({ notified: [] as any[], conversation: null as any, lead: null as any, leadWhere: null as any }))
vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findFirst: async ({ where }: any) => (where.account_id === ACC ? h.conversation : null) },
    lead: { findFirst: async (a: any) => { h.leadWhere = a.where; return h.lead } },
  },
}))
vi.mock('./notify-member', () => ({ notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve({ stored: true, telegram: 'sent' }) } }))

import { notifyLeadOwnerOfHandover } from './member-handoff'

const CONV = '33333333-3333-4333-8333-333333333333'
beforeEach(() => {
  h.notified = []
  h.conversation = { contact_id: 'c1' }
  h.lead = { id: 'l1', assigned_to: USER_A }
})

describe('notifyLeadOwnerOfHandover', () => {
  it('tells the agent who owns the contact lead, urgent, with a link to the chat', async () => {
    await notifyLeadOwnerOfHandover({ accountId: ACC, conversationId: CONV, who: 'Anu', reason: 'the customer asked for a person' })
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toMatchObject({ accountId: ACC, userId: USER_A, kind: 'customer_wants_person', urgent: true, leadId: 'l1', conversationId: CONV, link: `/inbox?c=${CONV}` })
    expect(h.leadWhere).toMatchObject({ account_id: ACC, contact_id: 'c1', assigned_to: { not: null } })
  })

  it('nobody is told when the lead has no owner, the contact has no lead, or the chat is not in this workspace', async () => {
    h.lead = null
    await notifyLeadOwnerOfHandover({ accountId: ACC, conversationId: CONV, who: 'x', reason: 'y' })
    h.lead = { id: 'l1', assigned_to: USER_A }
    await notifyLeadOwnerOfHandover({ accountId: ACC2, conversationId: CONV, who: 'x', reason: 'y' })
    h.conversation = { contact_id: null }
    await notifyLeadOwnerOfHandover({ accountId: ACC, conversationId: CONV, who: 'x', reason: 'y' })
    expect(h.notified).toHaveLength(0)
  })

  it('never throws', async () => {
    h.conversation = undefined
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(notifyLeadOwnerOfHandover({ accountId: ACC, conversationId: CONV, who: 'x', reason: 'y' })).resolves.toBeUndefined()
    spy.mockRestore()
  })
})

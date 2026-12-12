import { describe, expect, it, vi } from 'vitest'

/**
 * The read-time people-data guard covered sheets, tables and uploads only. A website page or a
 * chatbot's text that lists people is held back from customers the same way. Q&A pairs are
 * written one at a time by staff and are never judged by this rule.
 */

const h = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/db', () => ({ prisma: { aiKnowledgeItem: { findMany: async () => h.items } } }))
vi.mock('@/lib/data-store/people-tables', async (orig) => ({
  ...(await orig<typeof import('@/lib/data-store/people-tables')>()),
  peopleTableIds: async () => new Set<string>(),
}))

import { loadKnowledge } from './knowledge-store'

const LIST = [1, 2, 3, 4, 5, 6].map((n) => `Member ${n}: 98765 4321${n}`).join('\n')
const OWN_NUMBER = 'Opening hours 9 to 5. Call the office on 0484 2345678 or 984-701-2345. Fee 2360.'

function item(id: string, kind: string, content: string, over: Record<string, unknown> = {}) {
  return {
    id, kind, name: id, description: null, question: null, answer: null, content, source: null,
    source_ref: null, updated_at: new Date('2026-01-01T00:00:00Z'), department: null, priority: 0, account_id: 'acc',
    effective_from: null, effective_until: null, ...over,
  }
}

describe('people-list guard applies to every kind except Q&A', () => {
  it('holds back a website page and a chatbot text that list people', async () => {
    h.items = [item('web-list', 'website', LIST), item('bot-list', 'chatbot', LIST), item('web-ok', 'website', OWN_NUMBER)]
    const customer = await loadKnowledge('cfg-kinds-1', 'customer')
    expect(customer.documents.map((d) => d.id)).toEqual(['web-ok'])
    const staff = await loadKnowledge('cfg-kinds-2', 'all')
    expect(staff.documents.map((d) => d.id).sort()).toEqual(['bot-list', 'web-list', 'web-ok'])
  })

  it('a document that shows the business\'s own phone numbers is not held back', async () => {
    h.items = [item('about', 'document', OWN_NUMBER, { source: 'upload' })]
    const customer = await loadKnowledge('cfg-kinds-3', 'customer')
    expect(customer.documents.map((d) => d.id)).toEqual(['about'])
  })

  it('a Q&A pair is never judged by it', async () => {
    h.items = [item('qa1', 'qa', '', { question: 'Who to call?', answer: LIST })]
    const customer = await loadKnowledge('cfg-kinds-4', 'customer')
    expect(customer.qaPairs.map((q) => q.id)).toEqual(['qa1'])
  })
})

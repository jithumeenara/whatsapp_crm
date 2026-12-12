import { describe, expect, it, vi } from 'vitest'

/**
 * A list of people uploaded as a file (a CSV or Excel export of phone numbers
 * or emails) was saved as a 'document' for customers, and the people-data
 * guard only looked at sheet and table entries. So the list could be quoted
 * to a customer. Uploads and pasted text get the same check now.
 */

const h = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/db', () => ({ prisma: { aiKnowledgeItem: { findMany: async () => h.items } } }))
// The real contact-list rule; only the table lookup is stubbed.
vi.mock('@/lib/data-store/people-tables', async (orig) => ({
  ...(await orig<typeof import('@/lib/data-store/people-tables')>()),
  peopleTableIds: async () => new Set<string>(),
}))

import { loadKnowledge } from './knowledge-store'

const PEOPLE = [
  'Name,Phone,Email',
  'Asha,9876543210,asha@example.com',
  'Ravi,9876543211,ravi@example.com',
  'Meera,9876543212,meera@example.com',
  'Sunil,9876543213,sunil@example.com',
  'Divya,9876543214,divya@example.com',
  'Anil,9876543215,anil@example.com',
].join('\n')

function doc(id: string, source: string | null, content: string) {
  return {
    id, kind: 'document', name: id, description: null, question: null, answer: null, content, source,
    source_ref: null, updated_at: new Date('2026-01-01T00:00:00Z'), department: null, priority: 0, account_id: 'acc',
    effective_from: null, effective_until: null,
  }
}

describe('uploaded files that are lists of people', () => {
  it('never reach the customer-facing knowledge, but staff still see them', async () => {
    h.items = [doc('people-csv', 'upload', PEOPLE), doc('fees', 'upload', 'MBA fee is 10,400. The course runs for two years.')]
    const customer = await loadKnowledge('cfg-people-1', 'customer')
    expect(customer.documents.map((d) => d.id)).toEqual(['fees'])
    const staff = await loadKnowledge('cfg-people-2', 'all')
    expect(staff.documents.map((d) => d.id).sort()).toEqual(['fees', 'people-csv'])
  })

  // Owner decision 2026-12-12: a list of people pasted in by hand is held
  // back from customers too (it used to be left as it was).
  it('a pasted list of people is held back from customers too, staff still see it', async () => {
    h.items = [doc('pasted', null, PEOPLE), doc('notes', null, 'Office open 9 to 5. Call 0484 2345678 for help.')]
    const customer = await loadKnowledge('cfg-people-3', 'customer')
    expect(customer.documents.map((d) => d.id)).toEqual(['notes'])
    const staff = await loadKnowledge('cfg-people-4', 'all')
    expect(staff.documents.map((d) => d.id).sort()).toEqual(['notes', 'pasted'])
  })
})

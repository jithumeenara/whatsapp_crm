import { describe, expect, it, vi } from 'vitest'
import * as mask from './mask'

// Bug (review M1): a customer number written next to the business number joined
// into one run, and the run was dropped because the last ten digits matched.
const own = { phones: ['914712345678'], emails: [] as string[] }
const problem = (t: string) => mask.personalProblem(t, [], own)

describe('personalProblem with a customer number beside the business number', () => {
  it.each([
    'Call the ward on 98765 43210 - 0471 2345678',
    'Numbers: 9876543210 04712345678',
    '(98765) 43210 (0471) 2345678',
  ])('reports the customer number in %s', (t) => {
    expect(problem(t)).toMatch(/^Remove the phone number 98x+210 first\.$/)
  })
  it('still lets the business number alone through', () => {
    expect(problem('Reception: 0471 2345678')).toBeNull()
    expect(problem('Reception: +91 471 2345678.')).toBeNull()
  })
})

// Bug (review M2): a people list saved as customer knowledge whitelisted its numbers.
const h = vi.hoisted(() => ({ items: [] as Array<{ content: string }> }))
vi.mock('@/lib/db', () => ({
  prisma: {
    emailConfig: { findUnique: async () => null },
    aiKnowledgeItem: { findMany: async () => h.items },
  },
}))
describe('loadOwnContacts', () => {
  it('ignores numbers from a contact list, keeps those from ordinary text', async () => {
    const { loadOwnContacts } = await import('./own-contacts')
    const list = Array.from({ length: 8 }, (_, i) => `Name${i} Person, 98765${43210 + i}, p${i}@mail.com`).join('\n')
    h.items = [{ content: list }, { content: 'Reception is open 9 to 5. Call 0471 2345678.' }]
    const own2 = await loadOwnContacts('acc')
    expect(own2.phones).toEqual(['04712345678'])
    expect(own2.emails).toEqual([])
  })
})

// Accuracy review: two numbers in a row, glued prefixes, e-mail punctuation.
describe('personalProblem, more shapes', () => {
  it('reports the customer number when two numbers follow each other', () => {
    expect(mask.personalProblem('Call 98765 43210 98765 00000', [], { phones: ['9876500000'], emails: [] })).toMatch(/^Remove the phone number 98x+210 first\.$/)
  })
  it.each(['call9876543210', 'Ph.9876543210', 'whatsapp:9876543210'])('catches %s', (t) => {
    expect(mask.personalProblem(t, [], { phones: [], emails: [] })).toMatch(/^Remove the phone number 98x+210 first\.$/)
  })
  it('does not take an order id glued to letters for a phone', () => {
    expect(mask.personalProblem('Order ABC12345678 shipped', [], { phones: [], emails: [] })).toBeNull()
  })
  it.each(['us:info@clinic.com', '(info@clinic.com).', '<info@clinic.com>', 'Mail INFO@Clinic.com.'])('lets the own address through in %s', (t) => {
    expect(mask.personalProblem(t, [], { phones: [], emails: ['info@clinic.com'] })).toBeNull()
  })
  it('still reports another address', () => {
    expect(mask.personalProblem('(anu@example.com).', [], { phones: [], emails: ['info@clinic.com'] })).toBe('Remove the e-mail address a***@example.com first.')
  })
})

describe('loadOwnContacts sources', () => {
  it('stores clean addresses and reads only customer text entries, in a fixed order', async () => {
    const { loadOwnContacts } = await import('./own-contacts')
    h.items = [{ content: 'Write to info@clinic.com. Or call 0471 2345678 / 0471 2345679.' }]
    const args: unknown[] = []
    const db = (await import('@/lib/db')) as unknown as { prisma: { aiKnowledgeItem: { findMany: (a: unknown) => unknown } } }
    const orig = db.prisma.aiKnowledgeItem.findMany
    db.prisma.aiKnowledgeItem.findMany = async (a: unknown) => { args.push(a); return h.items }
    const own = await loadOwnContacts('acc')
    db.prisma.aiKnowledgeItem.findMany = orig as never
    expect(own.emails).toEqual(['info@clinic.com'])
    expect(own.phones.sort()).toEqual(['04712345678', '04712345679'])
    const w = (args[0] as { where: { kind: unknown }; orderBy: unknown })
    expect(w.where.kind).toBe('text')
    expect(w.orderBy).toBeDefined()
  })
})

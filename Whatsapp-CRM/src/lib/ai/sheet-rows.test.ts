import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  config: { id: 'cfg' } as { id: string } | null,
  allowedDocs: [] as Array<{ id: string }>,
  items: [] as Array<{ id: string; account_id: string; name: string; description: string | null; kind: string }>,
  stored: [] as Array<{ knowledge_id: string; account_id: string; headers: string[]; rows: string[][]; truncated: boolean }>,
  upserts: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async ({ where }: { where: { account_id: string } }) => (where.account_id === 'acc' ? h.config : null) },
    aiKnowledgeItem: {
      findMany: async ({ where }: { where: { account_id: string; kind: string; id: { in: string[] } } }) =>
        h.items.filter((i) => i.account_id === where.account_id && i.kind === where.kind && where.id.in.includes(i.id)),
    },
    aiKnowledgeSheetRows: {
      findFirst: async ({ where }: { where: { knowledge_id: string; account_id: string } }) =>
        h.stored.find((s) => s.knowledge_id === where.knowledge_id && s.account_id === where.account_id) ?? null,
      findMany: async ({ where }: { where: { account_id: string; knowledge_id: { in: string[] } } }) =>
        h.stored.filter((s) => s.account_id === where.account_id && where.knowledge_id.in.includes(s.knowledge_id)),
      upsert: async (a: Record<string, unknown>) => { h.upserts.push(a) },
    },
  },
}))
vi.mock('./knowledge-store', () => ({ loadKnowledge: async () => ({ documents: h.allowedDocs }) }))
vi.mock('./company-profile', () => ({ loadCompanyProfile: async () => ({ timezone: 'Asia/Kolkata' }) }))

import {
  loadSearchableSheets,
  saveSheetSync,
  searchSheetRows,
  summarizeSheetChange,
  summarizeTextChange,
  invalidateSearchableSheets,
} from './sheet-rows'

const HEAD = ['Course', 'Seats', 'Fee']
const ROWS = [
  ['MDP', '30', '₹12,000'],
  ['Lean', '20', '8,500'],
  ['Six Sigma', '15', '20,000'],
]

function seed(id = 'S1', rows: string[][] = ROWS, headers: string[] = HEAD, account = 'acc') {
  h.items.push({ id, account_id: account, name: 'Courses', description: 'Course list', kind: 'sheet' })
  h.stored.push({ knowledge_id: id, account_id: account, headers, rows, truncated: false })
  h.allowedDocs.push({ id })
}

beforeEach(() => {
  h.config = { id: 'cfg' }
  h.allowedDocs = []
  h.items = []
  h.stored = []
  h.upserts = []
  invalidateSearchableSheets('acc')
  invalidateSearchableSheets('other')
})

describe('searching a stored sheet', () => {
  it('finds an exact row and its fee', async () => {
    seed()
    const out = await searchSheetRows('acc', { table: 'Courses', filters: [{ column: 'Course', match: 'is', value: 'MDP' }] })
    expect(out.kind).toBe('records')
    if (out.kind !== 'records') return
    expect(out.matched).toBe(1)
    expect(out.records[0].line).toContain('Seats: 30')
    expect(out.records[0].line).toContain('12,000')
  })

  it('counts exactly: courses with at least 20 seats', async () => {
    seed()
    const out = await searchSheetRows('acc', { table: 'Courses', filters: [{ column: 'Seats', match: 'at_least', value: '20' }] })
    expect(out.kind === 'records' && out.matched).toBe(2)
  })

  it('compares fees as numbers whatever their formatting', async () => {
    seed()
    const out = await searchSheetRows('acc', { table: 'Courses', filters: [{ column: 'Fee', match: 'at_most', value: '12000' }] })
    expect(out.kind === 'records' && out.records.map((r) => r.line).join('|')).toMatch(/MDP[\s\S]*Lean|Lean[\s\S]*MDP/)
    expect(out.kind === 'records' && out.matched).toBe(2)
  })

  it('does not reach another account’s sheet', async () => {
    seed('S2', ROWS, HEAD, 'other')
    h.config = { id: 'cfg' }
    const out = await searchSheetRows('acc', { table: 'Courses' })
    expect(out.kind).toBe('error')
  })

  it('does not search a sheet that loadKnowledge held back (staff-only or a list of people)', async () => {
    seed('S3')
    h.allowedDocs = [] // the customer-knowledge guard dropped it
    expect(await loadSearchableSheets('acc')).toHaveLength(0)
  })

  it('does not search a sheet whose rows read as a contact list', async () => {
    const people = Array.from({ length: 6 }, (_, i) => [`Person ${i}`, `98470000${10 + i}`, 'Bank'])
    seed('S4', people, ['Name', 'WhatsApp', 'Bank'])
    expect(await loadSearchableSheets('acc')).toHaveLength(0)
  })

  it('leaves identity-number columns out of what can be searched or shown', async () => {
    seed('S5', [['MDP', '1234 5678 9012']], ['Course', 'Aadhaar number'])
    const [t] = await loadSearchableSheets('acc')
    expect(t.fields.map((f) => f.label)).toEqual(['Course'])
  })

  it('skips a sheet that has no stored rows yet', async () => {
    h.items.push({ id: 'S6', account_id: 'acc', name: 'New', description: null, kind: 'sheet' })
    h.allowedDocs.push({ id: 'S6' })
    expect(await loadSearchableSheets('acc')).toHaveLength(0)
  })

  it('an account with no AI config has nothing to search', async () => {
    expect((await searchSheetRows('nobody', {})).kind).toBe('error')
  })
})

describe('what changed on a sync', () => {
  it('counts rows added, removed and changed by first column', () => {
    const after = [
      ['MDP', '35', '₹12,000'], // changed
      ['Lean', '20', '8,500'],
      ['Agile', '10', '5,000'], // added; Six Sigma removed
    ]
    expect(summarizeSheetChange({ headers: HEAD, rows: ROWS }, { headers: HEAD, rows: after })).toBe('1 row added, 1 removed, 1 changed')
  })

  it('is null when nothing changed', () => {
    expect(summarizeSheetChange({ headers: HEAD, rows: ROWS }, { headers: HEAD, rows: ROWS })).toBeNull()
  })

  it('falls back to whole rows when the first column repeats', () => {
    const before = [['A', '1'], ['A', '2']]
    const after = [['A', '1'], ['A', '3']]
    expect(summarizeSheetChange({ headers: ['K', 'V'], rows: before }, { headers: ['K', 'V'], rows: after })).toBe('1 row added, 1 removed')
  })

  it('says when the columns changed', () => {
    expect(summarizeSheetChange({ headers: ['A'], rows: [['x']] }, { headers: ['A', 'B'], rows: [['x']] })).toBe('columns changed')
  })

  it('saveSheetSync returns the diff against the stored rows and stores the new ones', async () => {
    seed('S7')
    const sheet = { headers: HEAD, rows: [...ROWS, ['Agile', '10', '5,000']], truncated: false }
    const out = await saveSheetSync({ accountId: 'acc', itemId: 'S7', sheet })
    expect(out.summary).toBe('1 row added')
    expect(h.upserts[0]).toMatchObject({ where: { knowledge_id: 'S7' }, create: { account_id: 'acc', row_count: 4 } })
  })

  it('first save has nothing to compare with', async () => {
    const out = await saveSheetSync({ accountId: 'acc', itemId: 'new', sheet: { headers: HEAD, rows: ROWS, truncated: false } })
    expect(out.summary).toBeNull()
  })

  it('a website change is counted in characters', () => {
    expect(summarizeTextChange('Fees are 100 today', 'Fees are 1200 today')).toBe('1 character added')
    expect(summarizeTextChange('abcdef', 'abXYef')).toBe('2 characters added, 2 removed')
    expect(summarizeTextChange('same', 'same')).toBeNull()
  })
})

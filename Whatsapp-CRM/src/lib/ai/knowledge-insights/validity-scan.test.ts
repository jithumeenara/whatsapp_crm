import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  inserts: [] as unknown[][],
  missing: false,
}))

vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async () => {
      if (h.missing) throw new Error('relation "knowledge_validity_suggestions" does not exist')
      return h.items
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      if (h.missing) throw new Error('relation "knowledge_validity_suggestions" does not exist')
      expect(q.sql).toContain('ON CONFLICT (item_id, content_hash, suggested_until) DO NOTHING')
      h.inserts.push(q.values)
      return 1
    },
  },
}))

import { scanAccountValidity, SUGGESTIONS_PER_ITEM } from './validity-scan'

const NOW = new Date('2026-12-19T04:30:00.000Z')
beforeEach(() => { h.items = []; h.inserts = []; h.missing = false })

describe('scanAccountValidity', () => {
  it('writes one suggestion per date found, with the account and the entry', async () => {
    h.items = [
      { id: 'i1', kind: 'text', question: null, answer: null, content: 'The offer is valid till 31 March 2027.' },
      { id: 'i2', kind: 'qa', question: 'Is there a discount?', answer: 'Yes, last date 15/02/2027.', content: null },
      { id: 'i3', kind: 'text', question: null, answer: null, content: 'Founded 1998. No dates here.' },
    ]
    const r = await scanAccountValidity('acc', NOW)
    expect(r).toEqual({ scanned: 3, created: 2 })
    expect(h.inserts.map((v) => [v[0], v[1]])).toEqual([['acc', 'i1'], ['acc', 'i2']])
  })

  it('reads the same text to the same hash, so a rerun conflicts instead of duplicating', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'valid till 31 March 2027' }]
    await scanAccountValidity('acc', NOW)
    await scanAccountValidity('acc', NOW)
    expect(h.inserts[0]).toEqual(h.inserts[1])
  })

  it('a long price list gives at most a handful of suggestions per entry', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: Array.from({ length: 12 }, (_, i) => `Batch ${i} valid till ${i + 1} March 2027.`).join('\n') }]
    const r = await scanAccountValidity('acc', NOW)
    expect(r.created).toBe(SUGGESTIONS_PER_ITEM)
  })

  it('degrades quietly when migration 227 has not been run', async () => {
    h.missing = true
    expect(await scanAccountValidity('acc', NOW)).toEqual({ scanned: 0, created: 0, unavailable: true })
  })
})

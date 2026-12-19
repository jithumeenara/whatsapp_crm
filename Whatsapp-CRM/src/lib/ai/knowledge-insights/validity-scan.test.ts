import { beforeEach, describe, expect, it, vi } from 'vitest'

type Q = { sql: string; values: unknown[] }

const h = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  /** Rows already in knowledge_validity_suggestions: any status, any content hash. */
  existing: [] as Array<{ item_id: string; suggested_until: Date }>,
  inserts: [] as unknown[][],
  selects: [] as string[],
  stamps: [] as Array<{ sql: string; values: unknown[] }>,
  accounts: [{ account_id: 'acc' }] as Array<{ account_id: string }>,
  accountsFail: false,
  missing: null as null | string,
}))

vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: Q) => {
      if (h.missing) throw new Error(h.missing)
      if (q.sql.includes('SELECT DISTINCT account_id')) {
        if (h.accountsFail) throw new Error('connection reset')
        return h.accounts
      }
      if (q.sql.includes('FROM knowledge_validity_suggestions')) {
        const ids = q.values.flat() as string[]
        return h.existing.filter((e) => ids.includes(e.item_id))
      }
      h.selects.push(q.sql)
      return h.items
    },
    $executeRaw: async (q: Q) => {
      if (h.missing) throw new Error(h.missing)
      if (q.sql.includes('SET validity_scanned_at')) {
        h.stamps.push(q)
        return 1
      }
      expect(q.sql).toContain('ON CONFLICT (item_id, content_hash, suggested_until) DO NOTHING')
      h.inserts.push(q.values)
      return 1
    },
  },
}))

import { scanAccountValidity, runValidityScanDaily, SCAN_ITEM_CAP } from './validity-scan'

const NOW = new Date('2026-12-19T04:30:00.000Z')
const END_31_MAR_2027 = new Date('2027-03-31T18:29:59.999Z')
const TABLE_MISSING = 'relation "knowledge_validity_suggestions" does not exist'
beforeEach(() => {
  h.items = []; h.existing = []; h.inserts = []; h.selects = []; h.stamps = []
  h.accounts = [{ account_id: 'acc' }]; h.accountsFail = false; h.missing = null
})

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

  it('degrades quietly when migration 227 has not been run', async () => {
    h.missing = TABLE_MISSING
    expect(await scanAccountValidity('acc', NOW)).toEqual({ scanned: 0, created: 0, unavailable: true })
  })

  it('degrades quietly when only the validity_scanned_at column is missing', async () => {
    h.missing = 'column "validity_scanned_at" does not exist'
    expect(await scanAccountValidity('acc', NOW)).toEqual({ scanned: 0, created: 0, unavailable: true })
  })
})

describe('an entry with more than 5 dates is a price list or timetable', () => {
  it('is skipped entirely, not cut to the first 5', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: Array.from({ length: 12 }, (_, i) => `Batch ${i} valid till ${i + 1} March 2027.`).join('\n') }]
    const r = await scanAccountValidity('acc', NOW)
    expect(r.created).toBe(0)
    expect(h.inserts).toEqual([])
  })
  it('exactly 5 dates are all kept', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: Array.from({ length: 5 }, (_, i) => `Batch ${i} valid till ${i + 1} March 2027.`).join('\n') }]
    expect((await scanAccountValidity('acc', NOW)).created).toBe(5)
  })
})

describe('a date that was already seen is not suggested again', () => {
  it('a dismissed date comes back no more, even after the text was edited (new hash)', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'Edited wording. The offer is valid till 31 March 2027.' }]
    h.existing = [{ item_id: 'i1', suggested_until: END_31_MAR_2027 }]
    const r = await scanAccountValidity('acc', NOW)
    expect(r.created).toBe(0)
    expect(h.inserts).toEqual([])
  })
  it('a new date in the same entry is still suggested', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'Valid till 31 March 2027. Course B valid till 30 June 2027.' }]
    h.existing = [{ item_id: 'i1', suggested_until: END_31_MAR_2027 }]
    const r = await scanAccountValidity('acc', NOW)
    expect(r.created).toBe(1)
    expect((h.inserts[0][2] as Date).toISOString()).toBe('2027-06-30T18:29:59.999Z')
  })
  it('the same date on another entry is not affected', async () => {
    h.items = [{ id: 'i2', kind: 'text', question: null, answer: null, content: 'Valid till 31 March 2027.' }]
    h.existing = [{ item_id: 'i1', suggested_until: END_31_MAR_2027 }]
    expect((await scanAccountValidity('acc', NOW)).created).toBe(1)
  })
})

describe('entries past the cap are reached on later runs', () => {
  it('picks never-scanned or edited-since entries, never-scanned first, within the cap', async () => {
    await scanAccountValidity('acc', NOW)
    const sql = h.selects[0]
    expect(sql).toMatch(/validity_scanned_at IS NULL\s+OR\s+validity_scanned_at < updated_at/)
    expect(sql).toMatch(/ORDER BY validity_scanned_at ASC NULLS FIRST, updated_at ASC/)
    expect(sql).toContain('LIMIT')
    expect(sql).toContain('account_id')
  })

  it('marks exactly the entries it read as scanned, for this account, including ones with no date', async () => {
    h.items = [
      { id: 'i1', kind: 'text', question: null, answer: null, content: 'valid till 31 March 2027' },
      { id: 'i3', kind: 'text', question: null, answer: null, content: 'No dates here.' },
    ]
    await scanAccountValidity('acc', NOW)
    expect(h.stamps).toHaveLength(1)
    expect(h.stamps[0].sql).toContain('account_id')
    expect(h.stamps[0].values.flat()).toEqual(expect.arrayContaining(['acc', 'i1', 'i3']))
    expect(h.stamps[0].values.flat()).not.toContain('i2')
  })

  it('stamps with the moment the scan began, so an edit made during the scan is read next time', async () => {
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'valid till 31 March 2027' }]
    const before = Date.now()
    await scanAccountValidity('acc', NOW)
    const stamp = h.stamps[0].values.find((v) => v instanceof Date) as Date
    expect(stamp.getTime()).toBeGreaterThanOrEqual(before - 5)
    expect(stamp.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('does not stamp when nothing was read', async () => {
    await scanAccountValidity('acc', NOW)
    expect(h.stamps).toEqual([])
  })

  it('reads at most SCAN_ITEM_CAP entries per run', () => {
    expect(SCAN_ITEM_CAP).toBe(500)
  })
})

describe('runValidityScanDaily', () => {
  it('a failed run does not use up the day: the next call tries again', async () => {
    const t = new Date('2030-01-01T00:00:00.000Z')
    h.accountsFail = true
    await expect(runValidityScanDaily(t)).rejects.toThrow('connection reset')
    h.accountsFail = false
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'valid till 31 March 2031' }]
    const again = await runValidityScanDaily(new Date(t.getTime() + 60_000))
    expect(again).toBe(1)
  })
  it('after a good run it rests for 23 hours', async () => {
    const t = new Date('2031-01-01T00:00:00.000Z')
    h.items = [{ id: 'i1', kind: 'text', question: null, answer: null, content: 'valid till 31 March 2031' }]
    expect(await runValidityScanDaily(t)).toBe(1)
    expect(await runValidityScanDaily(new Date(t.getTime() + 3_600_000))).toBe(0)
  })
})

import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import {
  assembleLedger, costPer, funnelOf, gateSql, leadNamesSql, leadsSql, loadGate, loadLedger, moneySql, pct, per1k,
  postsSql, recordsSql, round2, safeDiv, type PostAgg,
} from './reel-roi'

/**
 * Reel ROI ledger: the money and ratio math (no division by zero, money
 * rounded, currencies never mixed), and every query scoped to the account.
 */

const ACC = '11111111-1111-1111-1111-111111111111'
const Q = { accountId: ACC, from: new Date('2026-10-31T18:30:00Z'), to: new Date('2026-11-30T18:30:00Z') }
const flat = (sql: { strings: readonly string[]; values: unknown[] }) => ({ text: sql.strings.join('?'), values: sql.values })

const post = (over: Partial<PostAgg> = {}): PostAgg => ({
  channel: 'instagram', post_id: '1789', comments: 0, commenters: 0, contacts: 0, dms: 0,
  caption: null, permalink: null, picture: null, likes: null, first_at: null, ...over,
})
const empty = { leads: [], leadNames: [], records: [], money: [], buyers: [], gate: [], meta: new Map() }

describe('ratio helpers', () => {
  it('never divides by zero or by an unknown', () => {
    expect(safeDiv(5, 0)).toBeNull()
    expect(safeDiv(5, null)).toBeNull()
    expect(safeDiv(null, 5)).toBeNull()
    expect(costPer(100, 0)).toBeNull()
    expect(costPer(null, 4)).toBeNull()
    expect(pct(3, 0)).toBeNull()
    expect(per1k(500, 0)).toBeNull()
    expect(per1k(500, null)).toBeNull()
  })

  it('rounds money to two places without float drift', () => {
    expect(round2(1.005)).toBe(1.01)
    expect(round2(0.1 + 0.2)).toBe(0.3)
    expect(costPer(100, 3)).toBe(33.33)
    expect(costPer(2, 3)).toBe(0.67)
    expect(per1k(1000, 3)).toBe(333333.33)
    expect(pct(1, 3)).toBe(33.3)
  })

  it('funnel percentages are of the stage before, and blank when that stage is 0 or unknown', () => {
    const f = funnelOf({ views: null, reach: null, comments: 4, contacts: 2, leads: 1, records: 0, buyers: 0 })
    expect(f[0]).toMatchObject({ key: 'views', label: 'Reach', value: null, pctOfPrev: null })
    expect(f[1].pctOfPrev).toBeNull() // comments ÷ unknown views
    expect(f[2].pctOfPrev).toBe(50)
    expect(f[3].pctOfPrev).toBe(50)
    expect(f[5].pctOfPrev).toBeNull() // paid ÷ 0 registrations
  })
})

describe('assembleLedger', () => {
  it('gives an empty ledger for no data', () => {
    const l = assembleLedger({ currency: 'INR', posts: [], ...empty })
    expect(l.rows).toEqual([])
    expect(l.totals).toMatchObject({ posts: 0, views: null, leads: 0, spend: null, costPerLead: null, costPerSale: null, revenuePer1kViews: null, revenueMain: 0 })
  })

  it('a post with comments but no outcomes shows zeros, not crashes or NaN', () => {
    const l = assembleLedger({ currency: 'INR', posts: [post({ comments: 3, commenters: 2 })], ...empty })
    const r = l.rows[0]
    expect(r).toMatchObject({ comments: 3, leads: 0, buyers: 0, revenueMain: 0, costPerLead: null, roas: null, views: null })
    expect(JSON.stringify(l)).not.toMatch(/NaN|Infinity/)
  })

  it('joins leads, records, money and ad spend into the ratios, per currency', () => {
    const meta = new Map([['instagram:1789', { views: 2000, reach: 1500, shares: 3, saves: 4, ad: { spend: 300, currency: 'INR', active: false } }]])
    const l = assembleLedger({
      currency: 'INR',
      posts: [post({ comments: 10, contacts: 6, dms: 5 })],
      leads: [{ channel: 'instagram', post_id: '1789', leads: 4, tagged: 3, won: 1 }],
      leadNames: [{ channel: 'instagram', post_id: '1789', id: 'l1', name: 'Asha' }],
      records: [{ channel: 'instagram', post_id: '1789', records: 2 }],
      money: [
        { channel: 'instagram', post_id: '1789', kind: 'payment', currency: 'INR', n: 1, amount: 999.995 },
        { channel: 'instagram', post_id: '1789', kind: 'order', currency: null, n: 1, amount: 500 },
        { channel: 'instagram', post_id: '1789', kind: 'deal', currency: 'USD', n: 1, amount: 20 },
      ],
      buyers: [{ channel: 'instagram', post_id: '1789', buyers: 2 }],
      gate: [{ channel: 'instagram', post_id: '1789', shown: 5, tapped: 4, followed: 3, delivered: 3, opened: 2 }],
      meta,
    })
    const r = l.rows[0]
    // 999.995 rounds to 1000.00; a missing order currency is the business's.
    expect(r.revenue).toEqual([{ currency: 'INR', amount: 1500 }, { currency: 'USD', amount: 20 }])
    expect(r.revenueMain).toBe(1500)
    expect(r.costPerLead).toBe(75)
    expect(r.costPerSale).toBe(150)
    expect(r.revenuePer1kViews).toBe(750)
    expect(r.roas).toBe(5)
    expect(r.gate.followed).toBe(3)
    expect(r.leadList).toEqual([{ id: 'l1', name: 'Asha' }])
    expect(r.funnel.map((s) => s.value)).toEqual([2000, 10, 6, 4, 2, 2])
    expect(l.totals.spend).toBe(300)
  })

  it('never adds spend in two currencies, and ROAS needs revenue in the spend currency', () => {
    const meta = new Map([
      ['instagram:a', { views: null, reach: null, shares: null, saves: null, ad: { spend: 10, currency: 'USD', active: true } }],
      ['instagram:b', { views: null, reach: null, shares: null, saves: null, ad: { spend: 100, currency: 'INR', active: true } }],
    ])
    const l = assembleLedger({ currency: 'INR', posts: [post({ post_id: 'a', comments: 1 }), post({ post_id: 'b', comments: 1 })], ...empty, meta })
    expect(l.totals.spend).toBeNull()
    expect(l.totals.costPerLead).toBeNull()
    expect(l.rows.every((r) => r.roas === 0 || r.roas === null)).toBe(true)
  })

  it('lists posts Meta published in the period even with no comments, and caps the rows', () => {
    const meta = new Map(Array.from({ length: 150 }, (_, i) => [`facebook:1_${i}`, { channel: 'facebook' as const, views: i, reach: null, shares: 0, saves: null, ad: null }]))
    const l = assembleLedger({ currency: 'INR', posts: [], ...empty, meta })
    expect(l.rows).toHaveLength(100)
    expect(l.rows[0].comments).toBe(0)
  })
})

describe('SQL is always scoped to the account', () => {
  const keys = ['instagram:1789']
  const builders = {
    posts: postsSql(Q),
    leads: leadsSql(Q, keys),
    leadNames: leadNamesSql(Q, keys),
    records: recordsSql(Q, keys),
    money: moneySql(Q, keys),
  }

  for (const [name, sql] of Object.entries(builders)) {
    it(`${name}: every table read carries account_id = the account`, () => {
      const { text, values } = flat(sql)
      expect(values).toContain(ACC)
      // Every "FROM/JOIN <table> <alias>" has "<alias>.account_id = ?" somewhere.
      const refs = [...text.matchAll(/\b(?:FROM|JOIN)\s+(social_comments|leads|data_records|whatsapp_payments|catalog_orders|deals|contacts)\s+(\w+)/g)]
      expect(refs.length).toBeGreaterThan(0)
      for (const [, table, alias] of refs) {
        expect(text, `${table} ${alias}`).toMatch(new RegExp(`\\b${alias}\\.account_id = \\?::uuid`))
      }
      // Numbers are cast, or Postgres sees bigint.
      expect(text).not.toMatch(/(LIMIT|days =>|mins =>)\s*\?(?!::int)/)
    })
  }

  it('the source file builds queries only with tagged templates (no $queryRawUnsafe, no string SQL)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'reel-roi.ts'), 'utf8')
    expect(src).not.toMatch(/\$queryRawUnsafe|\$executeRawUnsafe/)
    expect(src).not.toMatch(/Prisma\.raw\(/)
  })

  it('the period limits come in as bound values, never text', () => {
    const { text, values } = flat(postsSql({ ...Q, limit: 1000 }))
    expect(text).not.toContain('2026-')
    expect(values).toContain(Q.from)
    expect(values).toContain(Q.to)
    expect(values).toContain(100) // capped
  })
})

describe('follow gate (migration 202) is optional', () => {
  it('reads gate_events through comment_gates, scoped to the account on both tables, period bound', () => {
    const { text, values } = flat(gateSql(Q, ['instagram:1']))
    expect(text).toMatch(/e\.account_id = \?::uuid/)
    expect(text).toMatch(/g\.account_id = \?::uuid/)
    expect(values.filter((v) => v === ACC)).toHaveLength(2)
    expect(values).toContain(Q.from)
    expect(values).toContain(Q.to)
    for (const k of ['shown', 'tapped', 'followed', 'delivered', 'opened']) expect(values).toContain(k)
  })

  it('gives zeros and "not available" when only one of the tables exists', async () => {
    const half = { $queryRaw: vi.fn(async () => [{ table_name: 'comment_gates' }]) }
    expect(await loadGate(half as never, Q, ['instagram:1'])).toEqual({ available: false, rows: [] })
    expect(half.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('reads the counts when both tables exist', async () => {
    let i = 0
    const db = { $queryRaw: vi.fn(async () => (i++ === 0
      ? [{ table_name: 'comment_gates' }, { table_name: 'gate_events' }]
      : [{ channel: 'instagram', post_id: '1', shown: BigInt(5), tapped: BigInt(4), followed: BigInt(3), delivered: BigInt(2), opened: BigInt(1) }])) }
    const g = await loadGate(db as never, Q, ['instagram:1'])
    expect(g.available).toBe(true)
    expect(g.rows[0]).toMatchObject({ shown: 5, tapped: 4, followed: 3, delivered: 2, opened: 1 })
  })

  it('returns zeros, not an error, when the tables are absent or the query fails', async () => {
    const none = { $queryRaw: vi.fn(async () => []) }
    expect(await loadGate(none as never, Q, ['instagram:1'])).toEqual({ available: false, rows: [] })
    const boom = { $queryRaw: vi.fn(async () => { throw new Error('relation does not exist') }) }
    expect(await loadGate(boom as never, Q, ['instagram:1'])).toEqual({ available: false, rows: [] })
  })
})

describe('loadLedger', () => {
  it('runs one query per source for all posts (no per-post queries), and survives Meta failing', async () => {
    const calls: string[] = []
    const db = {
      $queryRaw: vi.fn(async (sql: { strings: readonly string[] }) => {
        const t = sql.strings.join('?')
        calls.push(t)
        if (t.includes('count(*)::int AS comments')) return Array.from({ length: 30 }, (_, i) => ({ channel: 'instagram', post_id: String(i), comments: BigInt(1), commenters: BigInt(1), contacts: BigInt(1), dms: BigInt(0) }))
        return []
      }),
    }
    const l = await loadLedger({ ...Q, currency: 'INR', db: db as never, meta: async () => { throw new Error('Meta down') } })
    expect(l.rows).toHaveLength(30)
    // posts + leads + names + records + money + gate column lookup.
    expect(calls.length).toBeLessThanOrEqual(6)
  })

  it('with no posts and no Meta posts, asks nothing more', async () => {
    const db = { $queryRaw: vi.fn(async () => []) }
    const l = await loadLedger({ ...Q, currency: 'INR', db: db as never })
    expect(l.rows).toEqual([])
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
  })
})

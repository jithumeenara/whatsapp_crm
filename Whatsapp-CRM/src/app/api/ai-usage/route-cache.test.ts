import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Usage tab shows how much of the AI's input Google reused from its cache
 * (migration 241), so Phase C of the RAG plan can be decided on numbers.
 * Only calls that recorded the figure count toward the share; a server
 * without the column shows no share rather than failing the whole tab.
 */

const h = vi.hoisted(() => ({
  cacheRows: [] as unknown[],
  cacheFails: false,
  cacheSql: '' as string,
  cacheValues: [] as unknown[],
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ userId: `u-${Math.random()}`, accountId: 'acc-1', role: 'admin' }),
  toErrorResponse: (e: unknown) => {
    throw e
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/cost-display', () => ({
  costDisplayFor: async () => ({ currency: 'INR', rate: 88.5, rateSource: 'suggested', rateFetchedAt: null, taxPercent: 0 }),
  toDisplayAmount: (usd: number) => usd,
}))

const agg = { _count: { _all: 0 }, _sum: { input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: 0 } }
vi.mock('@/lib/db', () => ({
  prisma: {
    aiUsageEvent: {
      aggregate: () => Promise.resolve(agg),
      groupBy: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      findMany: () => Promise.resolve([]),
    },
    $queryRaw: (sql: { strings?: string[]; values?: unknown[] }) => {
      const text = (sql.strings ?? []).join('?')
      if (text.includes('cached_input_tokens')) {
        h.cacheSql = text
        h.cacheValues = sql.values ?? []
        return h.cacheFails ? Promise.reject(new Error('column "cached_input_tokens" does not exist')) : Promise.resolve(h.cacheRows)
      }
      return Promise.resolve([])
    },
  },
}))

import { GET } from './route'

beforeEach(() => {
  h.cacheRows = []
  h.cacheFails = false
  h.cacheSql = ''
  h.cacheValues = []
})

const get = async () => (await GET(new Request('http://x/api/ai-usage?days=30'))).json()

describe('GET /api/ai-usage: cache reuse', () => {
  it('reports the share of input reused, from calls that recorded it, for this account only', async () => {
    h.cacheRows = [{ calls: BigInt(4), input_tokens: BigInt(10000), cached_input_tokens: BigInt(2500) }]
    const body = await get()
    expect(body.cache).toEqual({ calls: 4, input_tokens: 10000, cached_input_tokens: 2500, share: 0.25 })
    expect(h.cacheSql).toContain('cached_input_tokens IS NOT NULL')
    expect(h.cacheValues).toContain('acc-1')
  })

  it('no recorded calls yet: no share, not 0 %', async () => {
    h.cacheRows = [{ calls: BigInt(0), input_tokens: BigInt(0), cached_input_tokens: BigInt(0) }]
    const body = await get()
    expect(body.cache).toEqual({ calls: 0, input_tokens: 0, cached_input_tokens: 0, share: null })
  })

  it('a server without migration 241 still answers, with no cache figures', async () => {
    h.cacheFails = true
    const body = await get()
    expect(body.cache).toBeNull()
    expect(body.totals).toBeDefined()
  })
})

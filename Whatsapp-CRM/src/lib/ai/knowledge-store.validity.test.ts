import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Validity dates on knowledge entries ("When is this true?").
 *
 * The date boxes in Settings → AI → Training send a bare date
 * ("2026-12-12"), which is stored as midnight UTC. Read as an instant that
 * is 05:30 in Kolkata: an offer "until 12 December" stopped being quoted at
 * 05:30 on 12 December instead of at the end of that day, and one "from 12
 * December" started 5.5 hours late. The business's own zone decides.
 *
 * The database is mocked to ignore the where clause on purpose: the
 * decision has to be made by code, in the business zone, not by a query
 * written with the server clock.
 */

const h = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  zone: 'Asia/Kolkata' as string | null,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: { findMany: async () => h.items },
    companyProfile: { findFirst: async () => ({ timezone: h.zone }) },
  },
}))
vi.mock('@/lib/data-store/people-tables', () => ({
  looksLikeContactList: () => false,
  peopleTableIds: async () => new Set<string>(),
}))

import { loadKnowledge } from './knowledge-store'

let n = 0
function qa(id: string, from: string | null, until: string | null) {
  return {
    id,
    kind: 'qa',
    name: id,
    description: null,
    question: `Question ${id}?`,
    answer: `Answer ${id}`,
    content: null,
    source_ref: null,
    updated_at: new Date('2026-01-01T00:00:00Z'),
    department: null,
    priority: 0,
    account_id: 'acc-1',
    effective_from: from ? new Date(from) : null,
    effective_until: until ? new Date(until) : null,
  }
}

async function idsAt(now: string, items: Array<ReturnType<typeof qa>>, zone = 'Asia/Kolkata') {
  vi.setSystemTime(new Date(now))
  h.zone = zone
  // A fresh config and account each time: the loader and the zone lookup keep short in-memory copies.
  n += 1
  h.items = items.map((i) => ({ ...i, account_id: `acc-${n}` }))
  const loaded = await loadKnowledge(`cfg-${n}`, 'customer')
  return loaded.qaPairs.map((p) => p.id).sort()
}

describe('knowledge validity dates are read in the business zone', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('an expired offer is not returned', async () => {
    const items = [qa('old', null, '2026-11-30T00:00:00Z'), qa('open', null, null)]
    expect(await idsAt('2026-12-12T08:00:00Z', items)).toEqual(['open'])
  })

  it('a future offer is not returned yet', async () => {
    const items = [qa('soon', '2026-12-20T00:00:00Z', null), qa('open', null, null)]
    expect(await idsAt('2026-12-12T08:00:00Z', items)).toEqual(['open'])
  })

  it('an offer ending today is still valid until the end of the business day', async () => {
    const items = [qa('today', null, '2026-12-12T00:00:00Z')]
    // 22:00 on 12 December in Kolkata is 16:30Z — the date-only value is already behind us as an instant.
    expect(await idsAt('2026-12-12T16:30:00Z', items)).toEqual(['today'])
    // 23:59 Kolkata still counts.
    expect(await idsAt('2026-12-12T18:29:00Z', items)).toEqual(['today'])
    // 00:01 on 13 December Kolkata (18:31Z on the 12th) is over.
    expect(await idsAt('2026-12-12T18:31:00Z', items)).toEqual([])
  })

  it('an offer starting today is valid from the start of the business day, not 5.5 hours later', async () => {
    const items = [qa('begins', '2026-12-12T00:00:00Z', null)]
    // 00:30 on 12 December in Kolkata is 19:00Z on the 11th.
    expect(await idsAt('2026-12-11T19:00:00Z', items)).toEqual(['begins'])
    // 23:30 on 11 December Kolkata is 18:00Z on the 11th: not yet.
    expect(await idsAt('2026-12-11T18:00:00Z', items)).toEqual([])
  })

  it('uses the business zone, not the server clock, west of UTC too', async () => {
    const items = [qa('today', null, '2026-12-12T00:00:00Z')]
    // 20:00 in Los Angeles on 12 December is 04:00Z on the 13th.
    expect(await idsAt('2026-12-13T04:00:00Z', items, 'America/Los_Angeles')).toEqual(['today'])
    // 00:30 on 13 December in Los Angeles is 08:30Z.
    expect(await idsAt('2026-12-13T08:30:00Z', items, 'America/Los_Angeles')).toEqual([])
  })

  it('null on both sides is always valid, and an exact timestamp keeps its exact moment', async () => {
    const items = [qa('always', null, null), qa('timed', null, '2026-12-12T10:00:00Z')]
    expect(await idsAt('2026-12-12T09:59:00Z', items)).toEqual(['always', 'timed'])
    expect(await idsAt('2026-12-12T10:01:00Z', items)).toEqual(['always'])
  })

  it('falls back to Asia/Kolkata when the account has no zone set', async () => {
    const items = [qa('today', null, '2026-12-12T00:00:00Z')]
    expect(await idsAt('2026-12-12T16:30:00Z', items, null as unknown as string)).toEqual(['today'])
  })
})

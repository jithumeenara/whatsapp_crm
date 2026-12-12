import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Validity dates on knowledge entries ("When is this true?").
 *
 * Values are exact moments. The Training screen's date boxes send a bare
 * date; the routes turn it into the start / end of that day in the
 * BUSINESS's zone before saving (parseValidityInput), so the loader needs no
 * zone and an exact timestamp — even one at exactly 00:00:00Z — is never
 * widened into a whole day.
 *
 * The database is mocked to ignore the where clause on purpose: the
 * decision is made by code as well.
 */

const h = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/db', () => ({ prisma: { aiKnowledgeItem: { findMany: async () => h.items } } }))
vi.mock('@/lib/data-store/people-tables', () => ({
  looksLikeContactList: () => false,
  peopleTableIds: async () => new Set<string>(),
}))

import { loadKnowledge } from './knowledge-store'

let n = 0
function qa(id: string, from: string | null, until: string | null, updated = '2026-01-01T00:00:00Z') {
  return {
    id,
    kind: 'qa',
    name: id,
    description: null,
    question: `Question ${id}?`,
    answer: `Answer ${id}`,
    content: null,
    source_ref: null,
    source: null,
    updated_at: new Date(updated),
    department: null,
    priority: 0,
    account_id: 'acc-1',
    effective_from: from ? new Date(from) : null,
    effective_until: until ? new Date(until) : null,
  }
}

async function idsAt(now: string, items: Array<ReturnType<typeof qa>>) {
  vi.setSystemTime(new Date(now))
  n += 1
  h.items = items
  const loaded = await loadKnowledge(`cfg-${n}`, 'customer')
  return loaded.qaPairs.map((p) => p.id).sort()
}

describe('knowledge validity dates', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('an expired offer is not returned', async () => {
    const items = [qa('old', null, '2026-11-30T18:29:59.999Z'), qa('open', null, null)]
    expect(await idsAt('2026-12-12T08:00:00Z', items)).toEqual(['open'])
  })

  it('a future offer is not returned yet', async () => {
    const items = [qa('soon', '2026-12-19T18:30:00Z', null), qa('open', null, null)]
    expect(await idsAt('2026-12-12T08:00:00Z', items)).toEqual(['open'])
  })

  it('an offer saved as "until 12 December" in Kolkata (18:29:59.999Z) is valid to the end of that business day', async () => {
    const items = [qa('today', null, '2026-12-12T18:29:59.999Z')]
    expect(await idsAt('2026-12-12T16:30:00Z', items)).toEqual(['today'])
    expect(await idsAt('2026-12-12T18:29:59Z', items)).toEqual(['today'])
    expect(await idsAt('2026-12-12T18:30:00Z', items)).toEqual([])
  })

  it('an offer saved as "from 12 December" in Kolkata (11 Dec 18:30Z) starts at the start of that day', async () => {
    const items = [qa('begins', '2026-12-11T18:30:00Z', null)]
    expect(await idsAt('2026-12-11T18:29:00Z', items)).toEqual([])
    expect(await idsAt('2026-12-11T18:30:00Z', items)).toEqual(['begins'])
  })

  it('an exact timestamp at 00:00:00Z is an exact moment, never widened to a whole day', async () => {
    const until = [qa('until', null, '2026-12-12T00:00:00Z')]
    expect(await idsAt('2026-12-11T23:59:59Z', until)).toEqual(['until'])
    expect(await idsAt('2026-12-12T00:00:01Z', until)).toEqual([])
    const from = [qa('from', '2026-12-12T00:00:00Z', null)]
    expect(await idsAt('2026-12-11T23:59:59Z', from)).toEqual([])
    expect(await idsAt('2026-12-12T00:00:00Z', from)).toEqual(['from'])
  })

  it('null on both sides is always valid', async () => {
    expect(await idsAt('2026-12-12T09:59:00Z', [qa('always', null, null)])).toEqual(['always'])
  })
})

describe('the loaded version changes the moment an entry starts or stops being valid', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('one entry expiring as another begins, mid-hour, gives a different version (so cached chunks are rebuilt)', async () => {
    // Same count, same newest edit: only which entries are valid differs.
    const x = qa('x', null, '2026-12-12T10:10:00Z', '2026-01-05T00:00:00Z')
    const y = qa('y', '2026-12-12T10:10:00Z', null, '2026-01-01T00:00:00Z')
    const z = qa('z', null, null, '2026-01-10T00:00:00Z')
    h.items = [x, y, z]
    vi.setSystemTime(new Date('2026-12-12T10:05:00Z'))
    const before = await loadKnowledge('cfg-version', 'customer')
    expect(before.qaPairs.map((p) => p.id).sort()).toEqual(['x', 'z'])
    // Past the 10-second in-memory copy, still inside the same hour.
    vi.setSystemTime(new Date('2026-12-12T10:30:00Z'))
    const after = await loadKnowledge('cfg-version', 'customer')
    expect(after.qaPairs.map((p) => p.id).sort()).toEqual(['y', 'z'])
    expect(after.version).not.toBe(before.version)
  })

  it('the same valid entries give the same version, so nothing is rebuilt for no reason', async () => {
    h.items = [qa('a', null, null), qa('b', null, null)]
    vi.setSystemTime(new Date('2026-12-12T10:05:00Z'))
    const one = await loadKnowledge('cfg-same', 'customer')
    vi.setSystemTime(new Date('2026-12-12T10:45:00Z'))
    const two = await loadKnowledge('cfg-same', 'customer')
    expect(two.version).toBe(one.version)
  })
})

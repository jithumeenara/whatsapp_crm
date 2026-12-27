import { describe, expect, it, vi } from 'vitest'

// Lead AI step 7b: "best score first" in the pool still puts leads that may be fake last.
const h = vi.hoisted(() => ({ seen: [] as Array<{ sql: string; values: unknown[] }> }))
vi.mock('@/lib/db', () => ({
  prisma: { $queryRaw: (q: { sql: string; values: unknown[] }) => { h.seen.push({ sql: q.sql, values: q.values }); return Promise.resolve([{ id: 'a' }]) } },
}))

import { pageByScore } from './lead-points-store'

describe('pageByScore with fakeLast', () => {
  it('orders by the standing flag of this account first, then by score', async () => {
    await pageByScore('acc', ['a'], 0, 25, true)
    const q = h.seen[0].sql
    expect(q).toMatch(/ORDER BY EXISTS \(SELECT 1 FROM lead_fake_flags f WHERE f\.lead_id = leads\.id AND f\.account_id = leads\.account_id AND f\.flagged_at IS NOT NULL\), \(CASE WHEN/)
  })

  it('without it: no flag in the order', async () => {
    h.seen = []
    await pageByScore('acc', ['a'], 0, 25)
    expect(h.seen[0].sql).not.toContain('lead_fake_flags')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const T = 'aaaaaaaa-0000-4000-8000-000000000001'

const h = vi.hoisted(() => ({
  who: 'admin' as 'none' | 'agent' | 'admin' | 'owner',
  table: { id: 'aaaaaaaa-0000-4000-8000-000000000001' } as null | Record<string, unknown>,
  tableWhere: null as unknown,
  queried: [] as unknown[],
  executed: [] as unknown[],
  removed: 1,
  audits: [] as unknown[],
}))

const RANK: Record<string, number> = { agent: 1, admin: 3, owner: 4 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (h.who === 'none') return Promise.reject({ status: 401 })
    if ((RANK[h.who] ?? 0) < (RANK[min] ?? 99)) return Promise.reject({ status: 403 })
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.who })
  },
  toErrorResponse: (e: { status?: number }) =>
    new Response(JSON.stringify({ error: 'x' }), { status: e?.status ?? 500, headers: { 'content-type': 'application/json' } }),
}))
vi.mock('@/lib/audit', () => ({ audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    dataTable: { findFirst: (a: { where: unknown }) => { h.tableWhere = a.where; return Promise.resolve(h.table) } },
    $queryRaw: (...args: unknown[]) => { h.queried.push(args); return Promise.resolve([
      { public_ref: 'AAAA-BBBB-CCCC', failures: 10, locked_until: new Date('2026-12-20T10:00:00Z') },
    ]) },
    $executeRaw: (...args: unknown[]) => { h.executed.push(args); return Promise.resolve(h.removed) },
  },
}))

import { GET, POST } from './route'

const ctx = (id = T) => ({ params: Promise.resolve({ id }) })
const post = (body: unknown) =>
  POST(new Request('http://x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), ctx())

// Prisma.sql keeps the SQL text in `strings` and the values in `values`.
const sqlOf = (call: unknown[]) => {
  const q = call[0] as { strings?: string[]; sql?: string; values: unknown[] }
  return { text: (q.strings ?? [q.sql ?? '']).join('?'), values: q.values }
}

beforeEach(() => {
  h.who = 'admin'
  h.table = { id: T }
  h.tableWhere = null
  h.queried = []
  h.executed = []
  h.removed = 1
  h.audits = []
})

describe('locked references of the find-your-confirmation page', () => {
  it('needs a login', async () => {
    h.who = 'none'
    expect((await GET(new Request('http://x'), ctx())).status).toBe(401)
    expect((await post({ ref: 'A' })).status).toBe(401)
  })

  it('refuses an agent', async () => {
    h.who = 'agent'
    expect((await GET(new Request('http://x'), ctx())).status).toBe(403)
    expect((await post({ ref: 'A' })).status).toBe(403)
    expect(h.executed).toHaveLength(0)
  })

  it("answers 404 for another account's table, and touches nothing", async () => {
    h.table = null
    expect((await GET(new Request('http://x'), ctx())).status).toBe(404)
    expect((await post({ ref: 'AAAA' })).status).toBe(404)
    expect(h.tableWhere).toMatchObject({ id: T, account_id: 'acc' })
    expect(h.executed).toHaveLength(0)
    expect(h.queried).toHaveLength(0)
  })

  it('refuses a bad reference', async () => {
    for (const ref of [undefined, 42, null, {}, '', '   ', 'x'.repeat(41)]) {
      expect((await post({ ref })).status).toBe(400)
    }
    expect((await post('not json')).status).toBe(400)
    expect(h.executed).toHaveLength(0)
  })

  it('unlocks only that table and reference, and audits it', async () => {
    const res = await post({ ref: '  AAAA-BBBB-CCCC ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, unlocked: true })
    expect(h.executed).toHaveLength(1)
    const { text, values } = sqlOf(h.executed[0] as unknown[])
    expect(text).toMatch(/DELETE FROM form_lookup_failures\s+WHERE table_id = [\s\S]*AND public_ref = /)
    // Only a reference locked right now is removed: an unlock never hands out fresh tries.
    expect(text).toMatch(/AND failures >= [\s\S]*AND window_start > now\(\) - interval '24 hours'/)
    expect(values).toEqual([T, 'AAAA-BBBB-CCCC', 10])
    expect(h.audits).toHaveLength(1)
  })

  it('accepts a loosely typed reference and unlocks the stored form', async () => {
    const res = await post({ ref: 'aaaa bbbb cccc' })
    expect(res.status).toBe(200)
    const { values } = sqlOf(h.executed[0] as unknown[])
    expect(values).toEqual([T, 'AAAA-BBBB-CCCC', 10])
  })

  it('does not audit when nothing was locked', async () => {
    h.removed = 0
    const res = await post({ ref: 'NOPE' })
    expect(await res.json()).toEqual({ ok: true, unlocked: false })
    expect(h.audits).toHaveLength(0)
  })

  it('lists only locked references, with just the three fields', async () => {
    const res = await GET(new Request('http://x'), ctx())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      locked: [{ publicRef: 'AAAA-BBBB-CCCC', failures: 10, lockedUntil: '2026-12-20T10:00:00.000Z' }],
    })
    const { text, values } = sqlOf(h.queried[0] as unknown[])
    expect(text).toMatch(/failures >= /)
    expect(text).toMatch(/window_start > now\(\) - interval '24 hours'/)
    expect(text).toMatch(/LIMIT /)
    expect(values).toContain(T)
    expect(values).toContain(200)
  })
})

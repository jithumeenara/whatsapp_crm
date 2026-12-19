import { beforeEach, describe, expect, it, vi } from 'vitest'

// The review list for end dates found inside knowledge entries: who may use
// it, that every record is loaded with the caller's account, and that one
// suggestion is decided once and never overwrites an end date. The database
// is a small in-memory fake that understands just these statements.

const RANK: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

type Sug = { id: string; account_id: string; item_id: string; status: string; suggested_until: Date; evidence: string; created_at: number }
type Item = { id: string; account_id: string; name: string; ai_config_id: string; effective_until: Date | null; status: string; kind: string; content: string }

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  sugs: new Map<string, unknown>(),
  items: new Map<string, unknown>(),
  invalidated: [] as string[],
  scanCalls: [] as string[],
  limited: false,
  audits: [] as unknown[],
}))
const sugs = h.sugs as Map<string, Sug>
const items = h.items as Map<string, Item>

vi.mock('@/lib/auth/account', () => {
  class E extends Error { constructor(public status: number, m: string) { super(m) } }
  return {
    requireRole: async (min: string) => {
      if (h.role === 'none') throw new E(401, 'Unauthorized')
      if (RANK[h.role] < RANK[min]) throw new E(403, 'Forbidden')
      return { accountId: 'acc', userId: 'u1', role: h.role }
    },
    toErrorResponse: (e: unknown) => {
      const status = (e as { status?: number }).status
      if (status) return Response.json({ error: (e as Error).message }, { status })
      throw e
    },
  }
})
vi.mock('@/lib/audit', () => ({ audit: async (_c: unknown, e: unknown) => { h.audits.push(e) }, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
  RATE_LIMITS: { aiBatch: {} },
}))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: (id: string) => { h.invalidated.push(id) } }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/ai/knowledge-insights/validity-scan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/knowledge-insights/validity-scan')>()),
  isMissingTable: () => false,
  scanAccountValidity: async (acc: string) => { h.scanCalls.push(acc); return { scanned: 3, created: 1 } },
}))
vi.mock('@/lib/db', () => {
  const db = {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      if (q.sql.includes('ORDER BY s.suggested_until')) {
        const [acc] = q.values as [string]
        return [...sugs.values()]
          .filter((s) => s.account_id === acc && s.status === 'pending' && items.get(s.item_id)?.effective_until == null)
          .map((s) => ({ ...s, item_name: items.get(s.item_id)!.name }))
      }
      if (q.sql.includes('LEFT(content')) {
        // The entry as it is now (re-read inside the accept transaction): [cap, item id, account id].
        const [, itemId, acc] = q.values as [number, string, string]
        const i = items.get(itemId)
        return i && i.account_id === acc ? [{ kind: i.kind, question: null, answer: null, content: i.content, status: i.status }] : []
      }
      const [id, acc] = q.values as [string, string]
      const s = sugs.get(id)
      if (!s || s.account_id !== acc) return []
      const i = items.get(s.item_id)!
      return [{ item_id: s.item_id, item_name: i.name, ai_config_id: i.ai_config_id, suggested_until: s.suggested_until }]
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      const v = q.values as string[]
      if (q.sql.includes("SET status = 'accepted'")) {
        const [, id, acc] = v
        const s = sugs.get(id)
        if (!s || s.account_id !== acc || s.status !== 'pending') return 0
        s.status = 'accepted'
        return 1
      }
      if (q.sql.includes('AND id <>')) {
        const [, itemId, acc, id] = v
        let n = 0
        for (const s of sugs.values()) if (s.item_id === itemId && s.account_id === acc && s.status === 'pending' && s.id !== id) { s.status = 'dismissed'; n++ }
        return n
      }
      if (q.sql.includes('WHERE item_id')) {
        const [, itemId, acc] = v
        let n = 0
        for (const s of sugs.values()) if (s.item_id === itemId && s.account_id === acc && s.status === 'pending') { s.status = 'dismissed'; n++ }
        return n
      }
      const [, id, acc] = v
      const s = sugs.get(id)
      if (!s || s.account_id !== acc || s.status !== 'pending') return 0
      s.status = 'dismissed'
      return 1
    },
    aiKnowledgeItem: {
      updateMany: async ({ where, data }: { where: { id: string; account_id: string; effective_until: null }; data: { effective_until: Date } }) => {
        const i = items.get(where.id)
        if (!i || i.account_id !== where.account_id || i.effective_until !== null) return { count: 0 }
        i.effective_until = data.effective_until
        return { count: 1 }
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const before = JSON.stringify([[...sugs.entries()], [...items.entries()]])
      try {
        return await fn(db)
      } catch (err) {
        // roll back: put the snapshot back
        const [s, i] = JSON.parse(before) as [Array<[string, Sug]>, Array<[string, Item]>]
        sugs.clear(); items.clear()
        for (const [k, x] of s) sugs.set(k, { ...x, suggested_until: new Date(x.suggested_until) })
        for (const [k, x] of i) items.set(k, { ...x, effective_until: x.effective_until ? new Date(x.effective_until) : null })
        throw err
      }
    },
  }
  return { prisma: db }
})

import { GET as listGet } from './route'
import { POST as scanPost } from './scan/route'
import { POST as decidePost } from './[id]/route'

const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'
const S3 = '33333333-3333-4333-8333-333333333333'
const SOTHER = '44444444-4444-4444-8444-444444444444'
const I1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const I2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const IOTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
// 31 March next year: the end of that day in Kolkata, which is what the detector reads from the entry text below.
const NEXT_YEAR_NUM = new Date().getFullYear() + 1
const NEXT_YEAR = new Date(Date.UTC(NEXT_YEAR_NUM, 2, 31, 18, 29, 59, 999))
const TEXT = `The offer is valid till 31 March ${NEXT_YEAR_NUM}.`

const decide = (id: string, body: unknown) =>
  decidePost(new Request('http://x/v', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
const scan = () => scanPost(new Request('http://x/scan', { method: 'POST' }))

beforeEach(() => {
  h.role = 'admin'; h.limited = false; h.invalidated = []; h.scanCalls = []; h.audits = []
  sugs.clear(); items.clear()
  items.set(I1, { id: I1, account_id: 'acc', name: 'Fee list', ai_config_id: 'cfg', effective_until: null, status: 'trained', kind: 'text', content: TEXT })
  items.set(I2, { id: I2, account_id: 'acc', name: 'Hostel offer', ai_config_id: 'cfg', effective_until: null, status: 'trained', kind: 'text', content: TEXT })
  items.set(IOTHER, { id: IOTHER, account_id: 'other', name: 'Secret', ai_config_id: 'cfg2', effective_until: null, status: 'trained', kind: 'text', content: TEXT })
  const mk = (id: string, account_id: string, item_id: string): Sug => ({ id, account_id, item_id, status: 'pending', suggested_until: NEXT_YEAR, evidence: 'valid till soon', created_at: 1 })
  sugs.set(S1, mk(S1, 'acc', I1))
  sugs.set(S2, mk(S2, 'acc', I1)) // a second date for the same entry
  sugs.set(S3, mk(S3, 'acc', I2))
  sugs.set(SOTHER, mk(SOTHER, 'other', IOTHER))
})

describe('who may call', () => {
  it('no login is 401 on every route and nothing is touched', async () => {
    h.role = 'none'
    expect((await listGet()).status).toBe(401)
    expect((await scan()).status).toBe(401)
    expect((await decide(S1, { action: 'accept' })).status).toBe(401)
    expect(h.scanCalls).toEqual([])
    expect(sugs.get(S1)!.status).toBe('pending')
  })

  it('an agent, a supervisor and a viewer are refused with 403', async () => {
    for (const role of ['viewer', 'agent', 'supervisor']) {
      h.role = role
      expect((await listGet()).status, role).toBe(403)
      expect((await scan()).status, role).toBe(403)
      expect((await decide(S1, { action: 'accept' })).status, role).toBe(403)
    }
    expect(h.scanCalls).toEqual([])
    expect(items.get(I1)!.effective_until).toBeNull()
    expect(sugs.get(S1)!.status).toBe('pending')
  })

  it('an admin and an owner may', async () => {
    for (const role of ['admin', 'owner']) {
      h.role = role
      expect((await listGet()).status).toBe(200)
      expect((await scan()).status).toBe(200)
    }
  })
})

describe('list', () => {
  it('shows only this account, with the item name and whether the date has passed', async () => {
    sugs.get(S3)!.suggested_until = new Date(Date.now() - 86_400_000)
    const res = await listGet()
    const body = (await res.json()) as { suggestions: Array<{ id: string; item_name: string; passed: boolean }>; timezone: string }
    expect(body.timezone).toBe('Asia/Kolkata')
    expect(body.suggestions.map((s) => s.id).sort()).toEqual([S1, S2, S3].sort())
    expect(body.suggestions.find((s) => s.id === S3)).toMatchObject({ item_name: 'Hostel offer', passed: true })
    expect(body.suggestions.find((s) => s.id === S1)!.passed).toBe(false)
  })
})

describe('scan', () => {
  it('scans the caller\'s own account only', async () => {
    const res = await scan()
    expect(res.status).toBe(200)
    expect(h.scanCalls).toEqual(['acc'])
    expect(await res.json()).toMatchObject({ scanned: 3, created: 1 })
  })
  it('is rate limited and does not scan when limited', async () => {
    h.limited = true
    expect((await scan()).status).toBe(429)
    expect(h.scanCalls).toEqual([])
  })
})

describe('decide', () => {
  it('another account\'s suggestion is 404 and stays untouched', async () => {
    expect((await decide(SOTHER, { action: 'accept' })).status).toBe(404)
    expect((await decide(SOTHER, { action: 'dismiss' })).status).toBe(404)
    expect(sugs.get(SOTHER)!.status).toBe('pending')
    expect(items.get(IOTHER)!.effective_until).toBeNull()
  })

  it('a bad action is 400 and a bad id is 404', async () => {
    expect((await decide(S1, { action: 'delete' })).status).toBe(400)
    expect((await decide(S1, {})).status).toBe(400)
    expect((await decide(S1, null)).status).toBe(400)
    expect((await decide('not-an-id', { action: 'accept' })).status).toBe(404)
    expect(sugs.get(S1)!.status).toBe('pending')
  })

  it('accept sets the end date, closes the entry\'s other suggestions, forgets the cached knowledge and is audited', async () => {
    const res = await decide(S1, { action: 'accept' })
    expect(res.status).toBe(200)
    expect(items.get(I1)!.effective_until).toEqual(NEXT_YEAR)
    expect(sugs.get(S1)!.status).toBe('accepted')
    expect(sugs.get(S2)!.status).toBe('dismissed')
    expect(sugs.get(S3)!.status).toBe('pending')
    expect(h.invalidated).toEqual(['cfg'])
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0]).toMatchObject({ action: 'record.updated', target: { type: 'knowledge_source', id: I1 }, meta: { op: 'validity_accept' } })
  })

  it('accepting twice: the second answer is 409 "Already decided"', async () => {
    expect((await decide(S1, { action: 'accept' })).status).toBe(200)
    const again = await decide(S1, { action: 'accept' })
    expect(again.status).toBe(409)
    expect(((await again.json()) as { error: string }).error).toBe('Already decided')
  })

  it('two accepts at the same moment: one wins', async () => {
    const [a, b] = await Promise.all([decide(S1, { action: 'accept' }), decide(S1, { action: 'accept' })])
    expect([a.status, b.status].sort()).toEqual([200, 409])
  })

  it('dismiss, then accept: 409 and the entry gets no date', async () => {
    expect((await decide(S1, { action: 'dismiss' })).status).toBe(200)
    expect(sugs.get(S1)!.status).toBe('dismissed')
    expect((await decide(S1, { action: 'accept' })).status).toBe(409)
    expect(items.get(I1)!.effective_until).toBeNull()
  })

  it('accept after the entry text was edited so the date is gone: 409, nothing set, the suggestion leaves the list', async () => {
    items.get(I1)!.content = 'We no longer run this offer.'
    const res = await decide(S1, { action: 'accept' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('This entry has changed; scan again')
    expect(items.get(I1)!.effective_until).toBeNull()
    expect(sugs.get(S1)!.status).toBe('dismissed')
    expect(h.invalidated).toEqual([])
  })

  it('accept after the entry text now says a different date: 409 and nothing set', async () => {
    items.get(I1)!.content = `The offer is valid till 30 June ${NEXT_YEAR_NUM}.`
    expect((await decide(S1, { action: 'accept' })).status).toBe(409)
    expect(items.get(I1)!.effective_until).toBeNull()
    expect(sugs.get(S1)!.status).toBe('dismissed')
  })

  it('accept after the entry was switched off: 409 and nothing set', async () => {
    items.get(I1)!.status = 'disabled'
    const res = await decide(S1, { action: 'accept' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('This entry has changed; scan again')
    expect(items.get(I1)!.effective_until).toBeNull()
    expect(sugs.get(S1)!.status).toBe('dismissed')
  })

  it('accept never overwrites an end date the entry already has', async () => {
    const mine = new Date('2027-06-30T00:00:00.000Z')
    items.get(I1)!.effective_until = mine
    const res = await decide(S1, { action: 'accept' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe('This entry already has an end date')
    expect(items.get(I1)!.effective_until).toEqual(mine)
    // Nothing was accepted, and the entry's suggestions no longer wait in the list.
    expect(sugs.get(S1)!.status).toBe('dismissed')
    expect(sugs.get(S2)!.status).toBe('dismissed')
    expect(h.invalidated).toEqual([])
  })
})

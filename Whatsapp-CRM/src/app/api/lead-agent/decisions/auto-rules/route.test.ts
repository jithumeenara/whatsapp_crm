import { beforeEach, describe, expect, it, vi } from 'vitest'

// Attack tests for the "what the Lead AI decides itself" route: who may read/stop, what the body may carry,
// that only the caller's own account is touched, and that a DB error says nothing about the database.
const h = vi.hoisted(() => ({
  role: 'owner' as string,
  authed: true,
  rate: true,
  stopCalls: [] as unknown[][],
  listCalls: [] as string[],
  stopResult: true,
  listThrows: false,
  audits: [] as unknown[][],
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (!h.authed) { const e = new Error('Not signed in') as Error & { status: number }; e.status = 401; throw e }
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: h.rate }),
  rateLimitResponse: () => Response.json({ error: 'Too many requests.' }, { status: 429 }),
}))
vi.mock('@/lib/lead-agent/decisions/learn', () => ({
  isAutoGroup: (g: unknown) => g === 'assign' || g === 'make_lead' || g === 'big_lead',
  stopRule: (...a: unknown[]) => { h.stopCalls.push(a); return Promise.resolve(h.stopResult) },
  listRules: (acc: string) => {
    h.listCalls.push(acc)
    if (h.listThrows) return Promise.reject(new Error('relation "lead_agent_auto_rules" does not exist at postgres://secret'))
    return Promise.resolve([{ group: 'assign', label: 'who should take a lead', status: 'on', since: '2027-01-01T00:00:00Z', by: 'Anu' }])
  },
}))

import { GET, POST } from './route'

const post = (body: unknown) => POST(new Request('http://x', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) as never)

beforeEach(() => {
  h.role = 'owner'; h.authed = true; h.rate = true; h.stopCalls = []; h.listCalls = []; h.stopResult = true; h.listThrows = false; h.audits = []
})

describe('GET /api/lead-agent/decisions/auto-rules', () => {
  it('signed-out callers get 401, agents, supervisors and viewers 403', async () => {
    h.authed = false
    expect((await GET()).status).toBe(401)
    h.authed = true
    for (const role of ['viewer', 'agent', 'supervisor']) {
      h.role = role
      expect((await GET()).status).toBe(403)
    }
    expect(h.listCalls).toEqual([])
  })
  it('an admin reads only their own account, not cached', async () => {
    h.role = 'admin'
    const res = await GET()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(h.listCalls).toEqual(['acc'])
  })
  it('a database error gives a plain message, never the raw error', async () => {
    h.listThrows = true
    const res = await GET()
    expect(res.status).toBe(500)
    const text = JSON.stringify(await res.json())
    expect(text).not.toMatch(/postgres|relation|lead_agent_auto_rules/)
  })
})

describe('POST /api/lead-agent/decisions/auto-rules', () => {
  it('only owners and admins may stop it', async () => {
    h.authed = false
    expect((await post({ group: 'assign', action: 'stop' })).status).toBe(401)
    h.authed = true
    for (const role of ['viewer', 'agent', 'supervisor']) {
      h.role = role
      expect((await post({ group: 'assign', action: 'stop' })).status).toBe(403)
    }
    expect(h.stopCalls).toEqual([])
  })
  it('refuses bad bodies: not JSON, null, an array, unknown group, injected group, other actions', async () => {
    for (const body of ['not json', 'null', '[]', { group: 'everything', action: 'stop' }, { group: "assign' OR 1=1 --", action: 'stop' },
      { group: ['assign'], action: 'stop' }, { group: 'assign', action: 'on' }, { group: 'assign', action: 'turn_on' }, { group: 'assign' }]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(h.stopCalls).toEqual([])
  })
  it('an account id, user id or status in the body is ignored: the caller\'s own account and user are used', async () => {
    const res = await post({ group: 'make_lead', action: 'stop', account_id: 'other', accountId: 'other', userId: 'u9', status: 'on' })
    expect(res.status).toBe(200)
    expect(h.stopCalls).toHaveLength(1)
    expect(h.stopCalls[0].slice(0, 3)).toEqual(['acc', 'make_lead', 'u1'])
    expect(h.listCalls).toEqual(['acc'])
  })
  it('stopping is audited; stopping what was already stopped is not, and says so', async () => {
    expect(await (await post({ group: 'assign', action: 'stop' })).json()).toMatchObject({ ok: true, stopped: true })
    expect(h.audits).toHaveLength(1)
    h.stopResult = false
    expect(await (await post({ group: 'assign', action: 'stop' })).json()).toMatchObject({ ok: true, stopped: false })
    expect(h.audits).toHaveLength(1)
  })
  it('is rate limited before anything is read or changed', async () => {
    h.rate = false
    expect((await post({ group: 'assign', action: 'stop' })).status).toBe(429)
    expect(h.stopCalls).toEqual([])
  })
})

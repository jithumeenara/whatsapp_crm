import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'admin',
  restores: [] as Array<Record<string, unknown>>,
  lists: [] as unknown[],
  result: { ok: true } as { ok: boolean; reason?: string },
  audits: [] as unknown[],
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() } }))
vi.mock('@/lib/ai-agents/profile-store', () => ({
  listVersions: (accountId: string, key: string) => { h.lists.push([accountId, key]); return Promise.resolve([{ version: 2, createdAt: new Date('2026-12-06'), createdBy: 'secret-user-id', summary: 'formal' }]) },
  restoreVersion: (a: Record<string, unknown>) => {
    h.restores.push(a)
    return Promise.resolve(h.result.ok
      ? { ok: true, stored: { profile: { industry: '', tone: 'formal', reply_language: 'auto', instructions: '', qualification_questions: [], hot_rules: [], focus_products: [], never_say: [], alerts_enabled: false, alert_channels: [], alert_on: [] }, version: 5, updatedAt: new Date() } }
      : { ok: false, reason: h.result.reason })
  },
}))

import { GET, POST } from './route'

const ctx = (key: string) => ({ params: Promise.resolve({ key }) })
const post = (body: unknown, key = 'lead') => POST(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }) as never, ctx(key))

beforeEach(() => { h.role = 'admin'; h.restores = []; h.lists = []; h.result = { ok: true }; h.audits = [] })

describe('agent profile versions route', () => {
  it('any member can list, scoped to their account, and no user ids leave', async () => {
    h.role = 'viewer'
    const res = await GET(new Request('http://x') as never, ctx('lead'))
    expect(res.status).toBe(200)
    expect(h.lists[0]).toEqual(['acc', 'lead'])
    expect(JSON.stringify(await res.json())).not.toContain('secret-user-id')
  })

  it('only owners and admins can restore', async () => {
    h.role = 'supervisor'
    expect((await post({ version: 1 })).status).toBe(403)
    expect(h.restores).toHaveLength(0)
    h.role = 'admin'
    expect((await post({ version: 1 })).status).toBe(200)
    expect(h.restores[0]).toMatchObject({ accountId: 'acc', agentKey: 'lead', userId: 'u1', version: 1 })
    expect(h.audits).toHaveLength(1)
  })

  it('rejects a missing or bad version, and says when it is not found', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ version: 0 })).status).toBe(400)
    expect((await post({ version: '2' })).status).toBe(400)
    expect((await post({ version: 1.5 })).status).toBe(400)
    h.result = { ok: false, reason: 'not_found' }
    expect((await post({ version: 7 })).status).toBe(404)
    h.result = { ok: false, reason: 'damaged' }
    expect((await post({ version: 7 })).status).toBe(422)
    expect(h.audits).toHaveLength(0)
  })
})

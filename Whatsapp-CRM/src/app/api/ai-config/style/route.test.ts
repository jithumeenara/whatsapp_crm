import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The reply-style switch (S3): admins only, one of three modes, own
 *  workspace, audited, and an honest error when migration 230 is missing. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; checks: string }>,
  audits: 0,
  column: true,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'agent') throw Object.assign(new Error('Forbidden'), { status: 403 })
    return { userId: 'u1', accountId: 'acc-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => { h.audits += 1 } }))
vi.mock('@/lib/ai/reply-style-store', () => ({
  styleSettingsFor: async () => ({ checks: h.saved.at(-1)?.checks ?? 'off' }),
  setStyleSettings: async (account: string, s: { checks: string }) => {
    if (!h.column) return false
    h.saved.push({ account, checks: s.checks })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/style', () => {
  it('an agent cannot change it', async () => {
    h.role = 'agent'
    expect((await put({ checks: 'act' })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('only off, observe or act is accepted', async () => {
    for (const bad of ['on', 'ACT', 1, null, undefined]) expect((await put({ checks: bad })).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it("saves to the caller's workspace and audits it", async () => {
    const res = await put({ checks: 'observe', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', checks: 'observe' }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toMatchObject({ checks: 'observe', ready: true })
  })

  it('says so plainly when the database is not updated yet', async () => {
    h.column = false
    const res = await put({ checks: 'act' })
    expect(res.status).toBe(409)
    expect(h.audits).toBe(0)
  })
})

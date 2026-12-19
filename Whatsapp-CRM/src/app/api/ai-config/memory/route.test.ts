import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The conversation-memory switch (S2): admins only, one of three modes,
 *  own workspace, audited, and an honest error when migration 229 is missing. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; mode: string }>,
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
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({ gemini: { api_key: 'enc' } }) }))
vi.mock('@/lib/ai/conversation-memory-store', () => ({
  memorySettingsFor: async () => ({ mode: h.saved.at(-1)?.mode ?? 'off' }),
  setMemorySettings: async (account: string, s: { mode: string }) => {
    if (!h.column) return false
    h.saved.push({ account, mode: s.mode })
    return true
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg', provider_keys: {} }) } },
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/memory', () => {
  it('an agent cannot change it', async () => {
    h.role = 'agent'
    expect((await put({ mode: 'act' })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('only off, observe or act is accepted', async () => {
    for (const bad of ['on', 'ACT', 1, null, undefined, { mode: 'act' }]) expect((await put({ mode: bad })).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it("saves to the caller's workspace and audits it", async () => {
    const res = await put({ mode: 'observe', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', mode: 'observe' }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toMatchObject({ mode: 'observe', ready: true })
  })

  it('says so plainly when the database is not updated yet', async () => {
    h.column = false
    const res = await put({ mode: 'act' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/update/i)
    expect(h.audits).toBe(0)
  })
})

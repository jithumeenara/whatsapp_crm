import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Rebuild phase 2's switch: admins only, one of three modes, own
 *  workspace, audited, and an honest error when migration 230 is missing. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; mode: string }>,
  audits: 0,
  column: true,
  ai: true as boolean,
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
vi.mock('@/lib/ai/turn-plan-store', () => ({
  UNDERSTAND_MODES: ['off', 'observe', 'act'],
  understandSettingsFor: async () => ({ mode: h.saved.at(-1)?.mode ?? 'off' }),
  setUnderstandSettings: async (account: string, mode: string) => {
    if (!h.column) return false
    h.saved.push({ account, mode })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => (h.ai ? { id: 'cfg' } : null) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
  h.ai = true
})

describe('/api/ai-config/understand', () => {
  it('an agent can neither read nor change it', async () => {
    h.role = 'agent'
    expect((await put({ mode: 'act' })).status).toBe(403)
    expect((await GET()).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  // Owner OK 2026-12-26: On is opened (was "not built yet").
  it('only off, observe (Practice) or act (On) is accepted', async () => {
    for (const bad of ['on', 'ACT', 'Act', 1, null, undefined, { mode: 'act' }]) expect((await put({ mode: bad })).status).toBe(400)
    expect((await put(null)).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it("saves to the caller's workspace and audits it", async () => {
    const res = await put({ mode: 'observe', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', mode: 'observe' }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toEqual({ mode: 'observe', ready: true })
  })

  it('needs the AI assistant set up first', async () => {
    h.ai = false
    expect((await put({ mode: 'observe' })).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('says so plainly when the database is not updated yet', async () => {
    h.column = false
    expect((await put({ mode: 'observe' })).status).toBe(409)
    expect(h.audits).toBe(0)
  })
})

describe('On', () => {
  it('an admin can switch it on, audited, in their own workspace only', async () => {
    const res = await put({ mode: 'act', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', mode: 'act' }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toEqual({ mode: 'act', ready: true })
  })
})

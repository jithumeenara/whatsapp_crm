import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The lead-temperature switch (S5): admins only, one of three modes, own
 *  workspace, needs conversation memory on, audited, honest about 237. */

const h = vi.hoisted(() => ({
  role: 'admin',
  memory: 'observe',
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
vi.mock('@/lib/ai/conversation-memory-store', () => ({ memorySettingsFor: async () => ({ mode: h.memory }) }))
vi.mock('@/lib/ai/temperature-store', () => ({
  temperatureSettingsFor: async () => ({ mode: h.saved.at(-1)?.mode ?? 'off' }),
  setTemperatureSettings: async (account: string, s: { mode: string }) => {
    if (!h.column) return false
    h.saved.push({ account, mode: s.mode })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.memory = 'observe'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/temperature', () => {
  it('an agent cannot read or change it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect((await put({ mode: 'act' })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('only off, observe or act is accepted', async () => {
    for (const bad of ['on', 'ACT', 1, null, undefined]) expect((await put({ mode: bad })).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('cannot be switched on while conversation memory is off; off always works', async () => {
    h.memory = 'off'
    const res = await put({ mode: 'observe' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/Conversation memory/)
    expect((await put({ mode: 'off' })).status).toBe(200)
  })

  it("saves to the caller's workspace and audits it", async () => {
    const res = await put({ mode: 'act', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', mode: 'act' }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toEqual({ mode: 'act', memoryOn: true, ready: true })
  })

  it('says plainly when the server lacks migration 237', async () => {
    h.column = false
    const res = await put({ mode: 'observe' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/migration 237/)
    expect(h.audits).toBe(0)
  })
})

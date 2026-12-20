import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Emergency messages switch (S7): admins only, own workspace, never on
 *  without a valid number, fields copied one by one, audited, honest about 239. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; s: Record<string, unknown> }>,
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
vi.mock('@/lib/ai/emergency-store', () => ({
  emergencySettingsFor: async () => h.saved.at(-1)?.s ?? { enabled: false, line: '', message: '' },
  setEmergencySettings: async (account: string, s: Record<string, unknown>) => {
    if (!h.column) return false
    h.saved.push({ account, s })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/emergency', () => {
  it('an agent cannot read or change it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect((await put({ enabled: true, line: '108' })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('cannot be switched on without a valid number', async () => {
    expect((await put({ enabled: true })).status).toBe(400)
    expect((await put({ enabled: true, line: 'call reception' })).status).toBe(400)
    expect((await put({ enabled: 'yes', line: '108' })).status).toBe(400)
    expect((await put('not json')).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('a custom message must say where the number goes, and stay short', async () => {
    expect((await put({ enabled: true, line: '108', message: 'Come to the hospital.' })).status).toBe(400)
    expect((await put({ enabled: true, line: '108', message: `{line} ${'x'.repeat(600)}` })).status).toBe(400)
    expect((await put('x'.repeat(5000))).status).toBe(413)
  })

  it("saves only the three fields to the caller's workspace and audits it", async () => {
    const res = await put({ enabled: true, line: ' 0484 222 3333 ', message: 'Call {line} now.', account_id: 'other', extra: 1 })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', s: { enabled: true, line: '0484 222 3333', message: 'Call {line} now.' } }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toEqual({ enabled: true, line: '0484 222 3333', message: 'Call {line} now.', ready: true })
  })

  it('says plainly when the server lacks migration 239', async () => {
    h.column = false
    const res = await put({ enabled: false, line: '' })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/migration 239/)
    expect(h.audits).toBe(0)
  })
})

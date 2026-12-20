import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Reply length and tone: admins only, allowed values only, own workspace, audited. */

const h = vi.hoisted(() => ({
  role: 'admin',
  hasConfig: true,
  columnMissing: false,
  saved: [] as Array<{ account: string; style: unknown }>,
  audits: 0,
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
vi.mock('@/lib/ai/reply-format', async (orig) => {
  const real = await orig<typeof import('@/lib/ai/reply-format')>()
  return {
    ...real,
    replyFormatFor: async () => (h.saved.at(-1)?.style as never) ?? real.DEFAULT_REPLY_FORMAT,
    setReplyFormat: async (account: string, style: unknown) => {
      if (h.columnMissing) return false
      h.saved.push({ account, style })
      return true
    },
  }
})
vi.mock('@/lib/db', () => ({
  prisma: { aiConfig: { findUnique: async () => (h.hasConfig ? { id: 'cfg' } : null) } },
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
const good = { length: 'short', tone: 'formal', emoji: 'none' }
beforeEach(() => { h.role = 'admin'; h.hasConfig = true; h.columnMissing = false; h.saved = []; h.audits = 0 })

describe('/api/ai-config/reply-format', () => {
  it('an agent cannot change it', async () => {
    h.role = 'agent'
    expect((await put(good)).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('refuses values outside the allowed lists', async () => {
    for (const bad of [
      { ...good, length: 'huge' },
      { ...good, tone: '<script>' },
      { ...good, emoji: 3 },
      { tone: 'formal', emoji: 'none' },
      null,
      [],
    ]) expect((await put(bad)).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('needs the AI assistant set up first', async () => {
    h.hasConfig = false
    expect((await put(good)).status).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it('says the server needs an update when the column is missing, and audits nothing', async () => {
    h.columnMissing = true
    const res = await put(good)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/migration 230/)
    expect(h.audits).toBe(0)
  })

  it("saves only the three fields to the caller's workspace and audits it", async () => {
    const res = await put({ ...good, account_id: 'other', extra: 'x' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', style: good }])
    expect(h.audits).toBe(1)
    expect(await (await GET()).json()).toEqual(good)
  })
})

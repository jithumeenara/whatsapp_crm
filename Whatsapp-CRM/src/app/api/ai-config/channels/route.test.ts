import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The auto-reply channel switch: admins only, known channels only, own workspace, audited. */

const h = vi.hoisted(() => ({ role: 'admin', updates: [] as Array<{ where: unknown; data: unknown }>, audits: 0, stored: null as unknown }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'agent') throw Object.assign(new Error('Forbidden'), { status: 403 })
    return { userId: 'u1', accountId: 'acc-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => { h.audits += 1 } }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response(null, { status: 429 }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: {
      findUnique: async ({ where }: { where: { account_id: string } }) => (where.account_id === 'acc-1' ? { id: 'cfg-1', ai_auto_reply_enabled: true, ai_auto_reply_channels: h.stored } : null),
      update: async (a: { where: unknown; data: unknown }) => { h.updates.push(a); return {} },
    },
  },
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => { h.role = 'admin'; h.updates = []; h.audits = 0; h.stored = null })

describe('/api/ai-config/channels', () => {
  it('no list saved yet reads as WhatsApp only (the old default)', async () => {
    expect(await (await GET()).json()).toEqual({ enabled: true, channels: ['whatsapp'] })
  })
  it('an agent cannot change it', async () => {
    h.role = 'agent'
    expect((await put({ channels: ['instagram'] })).status).toBe(403)
  })
  it('unknown channel names are refused', async () => {
    for (const bad of [['instagram', 'evil'], 'instagram', null, [1]]) expect((await put({ channels: bad })).status).toBe(400)
    expect(h.updates).toHaveLength(0)
  })
  it('saves Instagram and Messenger beside WhatsApp, on the caller\'s own config, audited', async () => {
    const res = await put({ channels: ['facebook', 'instagram', 'whatsapp', 'whatsapp'] })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toEqual({ where: { id: 'cfg-1' }, data: { ai_auto_reply_channels: ['whatsapp', 'instagram', 'facebook'] } })
    expect(h.audits).toBe(1)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Telegram alert numbers (Settings → AI): admin only, a checked name and
 * number, a one-time start link to this workspace's own bot, removal only
 * of this workspace's numbers, audited.
 */

const h = vi.hoisted(() => ({ role: 'admin', added: [] as Array<Record<string, unknown>>, removed: [] as Array<[string, string]>, audits: 0, bot: { username: 'acme_bot' } as { username: string } | null }))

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
vi.mock('@/lib/telegram/store', () => ({ botForAccount: async () => h.bot }))
vi.mock('@/lib/ai/telegram-alert-numbers', async () => {
  const real = await vi.importActual<typeof import('@/lib/ai/telegram-alert-numbers')>('@/lib/ai/telegram-alert-numbers')
  return {
    cleanAlertPhone: real.cleanAlertPhone,
    listAlertNumbers: async () => [{ id: 'n1', name: 'Anu', phone: '919876543210', verified: true, pending: false }],
    addAlertNumber: async (a: Record<string, unknown>) => { h.added.push(a); return { ok: true, id: 'n2', payload: 'al' + 'x'.repeat(24), expiresAt: new Date('2026-12-01T00:00:00Z') } },
    removeAlertNumber: async (accountId: string, id: string) => { h.removed.push([accountId, id]); return true },
  }
})

import { DELETE, GET, POST } from './route'

const post = (body: unknown) => POST(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }))

beforeEach(() => { h.role = 'admin'; h.added = []; h.removed = []; h.audits = 0; h.bot = { username: 'acme_bot' } })

describe('/api/ai-config/telegram-alerts/numbers', () => {
  it('lists this workspace\'s numbers', async () => {
    const body = await (await GET()).json()
    expect(body.numbers).toHaveLength(1)
    expect(body.bot_connected).toBe(true)
  })
  it('an agent cannot add or remove', async () => {
    h.role = 'agent'
    expect((await post({ name: 'X', phone: '9876543210' })).status).toBe(403)
    expect((await DELETE(new Request('http://x?id=11111111-1111-1111-1111-111111111111', { method: 'DELETE' }))).status).toBe(403)
  })
  it('a bad name or number is refused', async () => {
    for (const b of [{ name: '', phone: '9876543210' }, { name: 'X', phone: '12' }, { name: 'x'.repeat(81), phone: '9876543210' }, { name: 5, phone: 5 }, null]) {
      expect((await post(b)).status).toBe(400)
    }
    expect(h.added).toHaveLength(0)
  })
  it('without a connected bot there is nothing to link to', async () => {
    h.bot = null
    expect((await post({ name: 'Anu', phone: '+91 98765 43210' })).status).toBe(400)
  })
  it('adds the cleaned number on this workspace and returns a start link to its own bot, audited', async () => {
    const res = await post({ name: '  Anu  ', phone: '+91 98765 43210', account_id: 'other', role: 'owner' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(h.added[0]).toEqual({ accountId: 'acc-1', userId: 'u1', name: 'Anu', phone: '919876543210' })
    expect(body.link).toBe(`https://t.me/acme_bot?start=al${'x'.repeat(24)}`)
    expect(h.audits).toBe(1)
  })
  it('removes only by a valid id, on this workspace', async () => {
    expect((await DELETE(new Request('http://x?id=nope', { method: 'DELETE' }))).status).toBe(400)
    const res = await DELETE(new Request('http://x?id=11111111-1111-1111-1111-111111111111', { method: 'DELETE' }))
    expect(res.status).toBe(200)
    expect(h.removed).toEqual([['acc-1', '11111111-1111-1111-1111-111111111111']])
  })
})

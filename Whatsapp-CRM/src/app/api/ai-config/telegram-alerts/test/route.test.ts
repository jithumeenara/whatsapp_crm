import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Owner's request (2026-12-06): WhatsApp handover alerts have a test
 * button; Telegram did not. "Send test alert" sends a clearly marked sample
 * through the very same path a real handover uses (numbers set in
 * Settings → AI first, otherwise the Admin Chat recipients), admin only,
 * rate limited, and says plainly when it reached nobody.
 */

const h = vi.hoisted(() => ({ role: 'admin', sent: 1, alerts: [] as Array<{ accountId: string; alert: Record<string, string> }>, audits: 0 }))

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
vi.mock('@/lib/ai/staff-telegram', () => ({
  sendTelegramStaffAlert: async (accountId: string, alert: Record<string, string>) => { h.alerts.push({ accountId, alert }); return h.sent },
}))

import { POST } from './route'

const post = () => POST(new Request('http://x', { method: 'POST' }))

beforeEach(() => { h.role = 'admin'; h.sent = 1; h.alerts = []; h.audits = 0 })

describe('POST /api/ai-config/telegram-alerts/test', () => {
  it('an agent cannot send it', async () => {
    h.role = 'agent'
    expect((await post()).status).toBe(403)
    expect(h.alerts).toHaveLength(0)
  })
  it('sends a clearly marked sample through the real alert path, for this workspace only, audited', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).sent).toBe(1)
    expect(h.alerts[0].accountId).toBe('acc-1')
    expect(h.alerts[0].alert.reason).toMatch(/test/i)
    expect(h.audits).toBe(1)
  })
  it('reaching nobody is said plainly, not reported as success', async () => {
    h.sent = 0
    const body = await (await post()).json()
    expect(body.sent).toBe(0)
    expect(body.message).toMatch(/nobody|no one|not sent/i)
  })
})

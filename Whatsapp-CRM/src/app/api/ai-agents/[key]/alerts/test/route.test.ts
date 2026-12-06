import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'admin',
  userId: 'u1',
  sent: [] as Array<Record<string, unknown>>,
  audits: [] as unknown[],
  reach: { telegram: 1, whatsapp: 0, skipped: null as string | null, notes: [] as string[] },
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: h.userId, role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() } }))
vi.mock('@/lib/ai-agents/alerts', () => ({ sendAgentAlert: (a: Record<string, unknown>) => { h.sent.push(a); return Promise.resolve(h.reach) } }))

import { POST } from './route'

const ctx = (key: string) => ({ params: Promise.resolve({ key }) })
const post = (key = 'lead') => POST(new Request('http://x', { method: 'POST' }) as never, ctx(key))

beforeEach(() => { h.role = 'admin'; h.userId = 'u1'; h.sent = []; h.audits = []; h.reach = { telegram: 1, whatsapp: 0, skipped: null, notes: [] } })

describe('send test alert route', () => {
  it('only owners and admins can send one', async () => {
    h.role = 'supervisor'; h.userId = 'u-sup'
    expect((await post()).status).toBe(403)
    h.role = 'agent'
    expect((await post()).status).toBe(403)
    expect(h.sent).toHaveLength(0)
  })

  it('sends a test alert for the caller’s own account, logs it, and says what happened', async () => {
    h.userId = 'u-ok'
    const res = await post()
    expect(res.status).toBe(200)
    expect(h.sent[0]).toMatchObject({ accountId: 'acc', agentKey: 'lead', test: true })
    expect(h.audits).toHaveLength(1)
    expect((await res.json()).message).toMatch(/1 on Telegram/)
  })

  it('says plainly when nothing could be sent', async () => {
    h.userId = 'u-none'
    h.reach = { telegram: 0, whatsapp: 0, skipped: null, notes: ['Nobody was reachable on Telegram.'] }
    expect((await (await post()).json()).message).toMatch(/Nothing was sent\. Nobody was reachable/)
  })

  it('is rate limited per person', async () => {
    h.userId = 'u-rate'
    for (let i = 0; i < 5; i++) expect((await post()).status).toBe(200)
    const res = await post()
    expect(res.status).toBe(429)
    expect(h.sent).toHaveLength(5)
  })

  it('knows only real agents', async () => {
    h.userId = 'u-404'
    expect((await post('nope')).status).toBe(404)
    expect(h.sent).toHaveLength(0)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ role: 'admin', upserts: [] as unknown[], audits: [] as unknown[], tmpl: null as unknown }))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() } }))
vi.mock('@/lib/lead-agent/store', () => ({
  getAgentSettings: () => Promise.resolve({ mode: 'off', dailyCap: 50, template: null, templateLanguage: null }),
  todaysCounters: () => Promise.resolve({ qualified: 0, assigned: 0, followUps: 0, drafts: 0, sent: 0 }),
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentSettings: { upsert: (a: unknown) => { h.upserts.push(a); return Promise.resolve({}) } },
    messageTemplate: { findFirst: () => Promise.resolve(h.tmpl), findMany: () => Promise.resolve([]) },
  },
}))

import { GET, PATCH } from './route'

const patch = (body: unknown) => PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }) as never)

beforeEach(() => { h.role = 'admin'; h.upserts = []; h.audits = []; h.tmpl = null })

describe('lead agent settings route', () => {
  it('supervisors can read, agents cannot', async () => {
    h.role = 'supervisor'; expect((await GET()).status).toBe(200)
    h.role = 'agent'; expect((await GET()).status).toBe(403)
  })
  it('only admins and owners can change it', async () => {
    h.role = 'supervisor'; expect((await patch({ mode: 'autopilot' })).status).toBe(403)
    h.role = 'agent'; expect((await patch({ mode: 'assist' })).status).toBe(403)
    expect(h.upserts).toHaveLength(0)
    h.role = 'admin'; expect((await patch({ mode: 'assist' })).status).toBe(200)
  })
  it('saves into the caller\'s own account and audits the change', async () => {
    await patch({ mode: 'assist', daily_cap: 20 })
    expect(h.upserts[0]).toMatchObject({ where: { account_id: 'acc' }, create: { account_id: 'acc', mode: 'assist', daily_send_cap: 20, updated_by: 'u1' } })
    expect(h.audits).toHaveLength(1)
  })
  it('rejects a bad mode, cap or unknown template, and ignores other fields', async () => {
    expect((await patch({ mode: 'turbo' })).status).toBe(400)
    expect((await patch({ daily_cap: -1 })).status).toBe(400)
    expect((await patch({ daily_cap: 'lots' })).status).toBe(400)
    expect((await patch({ template: 'nope' })).status).toBe(400)
    expect((await patch({ account_id: 'other', role: 'owner' })).status).toBe(400)
    expect(h.upserts).toHaveLength(0)
  })
})

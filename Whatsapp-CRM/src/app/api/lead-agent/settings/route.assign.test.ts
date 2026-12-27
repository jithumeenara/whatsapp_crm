import { beforeEach, describe, expect, it, vi } from 'vitest'

/** "Who gets new leads": method from an allow-list, the person a member of THIS account, admins only. */
const h = vi.hoisted(() => ({
  role: 'admin',
  upserts: [] as Array<Record<string, unknown>>,
  audits: [] as Array<unknown[]>,
  memberWheres: [] as Array<Record<string, unknown>>,
  member: true,
  stored: { assignMethod: 'round_robin', assignUserId: null as string | null },
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }
const PERSON = '33333333-3333-4333-8333-333333333333'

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
  getAgentSettings: () => Promise.resolve({ mode: 'off', dailyCap: 50, template: null, templateLanguage: null, ...h.stored }),
  todaysCounters: () => Promise.resolve({ qualified: 0, assigned: 0, followUps: 0, drafts: 0, sent: 0 }),
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentSettings: { upsert: (a: Record<string, unknown>) => { h.upserts.push(a); return Promise.resolve({}) } },
    messageTemplate: { findFirst: () => Promise.resolve(null), findMany: () => Promise.resolve([]) },
    profile: { findFirst: (a: { where: Record<string, unknown> }) => { h.memberWheres.push(a.where); return Promise.resolve(h.member ? { user_id: PERSON } : null) } },
  },
}))

import { GET, PATCH } from './route'

const patch = (body: unknown) => PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }) as never)
const created = () => (h.upserts[0] as { create: Record<string, unknown> }).create

beforeEach(() => { h.role = 'admin'; h.upserts = []; h.audits = []; h.memberWheres = []; h.member = true; h.stored = { assignMethod: 'round_robin', assignUserId: null } })

describe('who gets new leads — settings route', () => {
  it('GET returns the two fields', async () => {
    h.stored = { assignMethod: 'specific', assignUserId: PERSON }
    const j = await (await GET()).json()
    expect(j).toMatchObject({ assign_method: 'specific', assign_user_id: PERSON })
  })
  it('GET on a workspace with nothing stored: round robin, no person', async () => {
    const j = await (await GET()).json()
    expect(j).toMatchObject({ assign_method: 'round_robin', assign_user_id: null })
  })
  it('Best closer saves, with no person stored', async () => {
    h.stored = { assignMethod: 'specific', assignUserId: PERSON }
    expect((await patch({ assign_method: 'best_closer', assign_user_id: PERSON })).status).toBe(200)
    expect(created()).toMatchObject({ account_id: 'acc', assign_method: 'best_closer', assign_user_id: null })
  })
  it('each allowed method saves, and the audit entry carries the change', async () => {
    for (const m of ['round_robin', 'least_busy', 'pool']) {
      h.upserts = []; h.audits = []
      expect((await patch({ assign_method: m })).status).toBe(200)
      expect(created()).toMatchObject({ account_id: 'acc', assign_method: m, assign_user_id: null, updated_by: 'u1' })
      expect(JSON.stringify(h.audits[0])).toContain('assign_method')
    }
  })
  it('an unknown method is refused', async () => {
    expect((await patch({ assign_method: 'banana' })).status).toBe(400)
    expect((await patch({ assign_method: 5 })).status).toBe(400)
    expect(h.upserts).toHaveLength(0)
  })
  it('one person: saved only for a reply-capable member of THIS account (looked up with account_id)', async () => {
    expect((await patch({ assign_method: 'specific', assign_user_id: PERSON })).status).toBe(200)
    expect(h.memberWheres[0]).toMatchObject({ account_id: 'acc', user_id: PERSON })
    expect(created()).toMatchObject({ assign_method: 'specific', assign_user_id: PERSON })
  })
  it('one person who is not a member of this account: refused, nothing saved', async () => {
    h.member = false
    expect((await patch({ assign_method: 'specific', assign_user_id: PERSON })).status).toBe(400)
    expect(h.upserts).toHaveLength(0)
  })
  it('one person with no person, or a malformed id: refused', async () => {
    expect((await patch({ assign_method: 'specific' })).status).toBe(400)
    expect((await patch({ assign_method: 'specific', assign_user_id: 'x\'; DROP' })).status).toBe(400)
    expect((await patch({ assign_method: 'specific', assign_user_id: 42 })).status).toBe(400)
    expect(h.upserts).toHaveLength(0)
  })
  it('changing only the person while "one person" is stored re-checks that person', async () => {
    h.stored = { assignMethod: 'specific', assignUserId: PERSON }
    h.member = false
    expect((await patch({ assign_user_id: PERSON })).status).toBe(400)
  })
  it('switching away from one person clears the stored person', async () => {
    h.stored = { assignMethod: 'specific', assignUserId: PERSON }
    await patch({ assign_method: 'pool' })
    expect(created()).toMatchObject({ assign_method: 'pool', assign_user_id: null })
  })
  it('only admins and owners can change it', async () => {
    h.role = 'supervisor'; expect((await patch({ assign_method: 'pool' })).status).toBe(403)
    h.role = 'agent'; expect((await patch({ assign_method: 'pool' })).status).toBe(403)
    expect(h.upserts).toHaveLength(0)
  })
})

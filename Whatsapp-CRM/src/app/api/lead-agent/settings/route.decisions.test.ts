import { beforeEach, describe, expect, it, vi } from 'vitest'

/** "Decisions when stuck" through the settings route: admins only, allow-listed, validated, audited. */
const h = vi.hoisted(() => ({
  role: 'admin',
  upserts: [] as Array<Record<string, unknown>>,
  audits: [] as Array<unknown[]>,
  saved: { decisions_enabled: false, ask_new_chat_leads: 'off', escalate_after_minutes: 15, default_after_minutes: 120 } as Record<string, unknown>,
}))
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
vi.mock('@/lib/lead-agent/decisions/alerts-gate', () => ({ alertsEnabledFor: () => Promise.resolve(false) }))
vi.mock('@/lib/lead-agent/decisions/recipients', () => ({ decisionRecipients: () => Promise.resolve([]) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentSettings: {
      findUnique: () => Promise.resolve({ account_id: 'acc', ...h.saved }),
      upsert: (a: Record<string, unknown>) => { h.upserts.push(a); return Promise.resolve({}) },
    },
    messageTemplate: { findFirst: () => Promise.resolve(null), findMany: () => Promise.resolve([]) },
  },
}))

import { GET, PATCH } from './route'

const patch = (body: unknown) => PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }) as never)
beforeEach(() => { h.role = 'admin'; h.upserts = []; h.audits = [] })

describe('settings route: decisions when stuck', () => {
  it('only admins and owners can switch it on', async () => {
    h.role = 'supervisor'
    expect((await patch({ decisions_enabled: true })).status).toBe(403)
    expect(h.upserts).toHaveLength(0)
    h.role = 'admin'
    expect((await patch({ decisions_enabled: true })).status).toBe(200)
    expect(h.upserts[0]).toMatchObject({ where: { account_id: 'acc' }, update: { decisions_enabled: true, updated_by: 'u1' } })
  })

  it('copies only the allowed fields and never lets the body set ids or the account', async () => {
    await patch({ decisions_enabled: true, ask_new_chat_leads: 'ask', account_id: 'other', updated_by: 'evil' })
    const u = h.upserts[0] as { update: Record<string, unknown>; create: Record<string, unknown> }
    expect(u.update).toEqual({ decisions_enabled: true, ask_new_chat_leads: 'ask', updated_by: 'u1' })
    expect(u.create.account_id).toBe('acc')
  })

  it('rejects bad values with a plain message and saves nothing', async () => {
    for (const body of [{ ask_new_chat_leads: 'x' }, { escalate_after_minutes: 1 }, { decisions_enabled: 'yes' }, { escalate_after_minutes: 200 }]) {
      const res = await patch(body)
      expect(res.status).toBe(400)
      expect(typeof (await res.json()).error).toBe('string')
    }
    expect(h.upserts).toHaveLength(0)
  })

  it('audits the before and after of the decision fields', async () => {
    await patch({ decisions_enabled: true })
    expect(h.audits).toHaveLength(1)
    const meta = h.audits[0][2] as { before: Record<string, unknown>; after: Record<string, unknown> }
    expect(meta.before['decisions.decisions_enabled']).toBe(false)
    expect(meta).toHaveProperty('after')
  })

  it('GET returns the decision settings and whether alerts are on', async () => {
    h.role = 'supervisor'
    const body = await (await GET()).json()
    expect(body.decisions).toMatchObject({ decisions_enabled: false, ask_new_chat_leads: 'off', escalate_after_minutes: 15 })
    expect(body.decisions_alerts_on).toBe(false)
    expect(body.decisions_recipients).toEqual([])
  })
})

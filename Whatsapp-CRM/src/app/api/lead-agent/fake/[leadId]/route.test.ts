import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7b: "Not fake" clears a flag only on a lead the person may see, in their own account.
const ID = '11111111-2222-4333-8444-555555555555'
const h = vi.hoisted(() => ({
  role: 'agent' as string,
  denied: false,
  lead: { id: '11111111-2222-4333-8444-555555555555' } as null | { id: string },
  leadWhere: null as null | Record<string, unknown>,
  clears: [] as unknown[][],
  cleared: true,
  audits: 0,
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => (h.denied ? Promise.reject(Object.assign(new Error('Not allowed'), { status: 403 })) : Promise.resolve({ accountId: 'acc', userId: 'me', role: h.role })),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string; status?: number }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response(null, { status: 429 }) }))
vi.mock('@/lib/audit', () => ({ audit: () => { h.audits++; return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/lead-agent/fake-lead', () => ({ clearFakeFlag: (...a: unknown[]) => { h.clears.push(a); return Promise.resolve(h.cleared) } }))
vi.mock('@/lib/db', () => ({
  prisma: { lead: { findFirst: (a: { where: Record<string, unknown> }) => { h.leadWhere = a.where; return Promise.resolve(h.lead) } } },
}))

import { NextRequest } from 'next/server'
import { PATCH } from './route'

const call = (id: string, body: unknown) =>
  PATCH(new NextRequest(`http://x/api/lead-agent/fake/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ leadId: id }) })

describe('PATCH /api/lead-agent/fake/[leadId]', () => {
  beforeEach(() => {
    h.role = 'agent'; h.denied = false; h.lead = { id: ID }; h.leadWhere = null; h.clears = []; h.cleared = true; h.audits = 0
  })

  it('an agent clears it on a lead in their scope; the account comes from the session', async () => {
    const r = await call(ID, { action: 'not_fake', account_id: 'other', userId: 'boss' })
    expect(r.status).toBe(200)
    expect(h.leadWhere).toMatchObject({ id: ID, account_id: 'acc' })
    expect(JSON.stringify(h.leadWhere)).toContain('assigned_to')
    expect(h.clears[0].slice(0, 3)).toEqual(['acc', ID, 'me'])
    expect(h.audits).toBe(1)
  })

  it('a supervisor sees any lead of the account', async () => {
    h.role = 'supervisor'
    await call(ID, { action: 'not_fake' })
    expect(h.leadWhere).toEqual({ id: ID, account_id: 'acc' })
  })

  it('another account\'s lead (or out of scope) is not found and nothing changes', async () => {
    h.lead = null
    const r = await call(ID, { action: 'not_fake' })
    expect(r.status).toBe(404)
    expect(h.clears).toEqual([])
  })

  it('a bad id or a wrong action is refused before any read', async () => {
    expect((await call('abc', { action: 'not_fake' })).status).toBe(404)
    expect((await call(ID, { action: 'fake' })).status).toBe(400)
    expect((await call(ID, null)).status).toBe(400)
    expect(h.leadWhere).toBeNull()
  })

  it('no role: refused', async () => {
    h.denied = true
    expect((await call(ID, { action: 'not_fake' })).status).toBe(403)
    expect(h.clears).toEqual([])
  })

  it('twice is once: no second audit when nothing was cleared', async () => {
    h.cleared = false
    expect((await call(ID, { action: 'not_fake' })).status).toBe(200)
    expect(h.audits).toBe(0)
  })
})

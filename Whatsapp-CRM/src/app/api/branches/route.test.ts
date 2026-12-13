import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const MINE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const NUM = '33333333-3333-4333-8333-333333333333'
const LEAD = '44444444-4444-4444-8444-444444444444'

const h = vi.hoisted(() => ({
  role: 'owner' as string,
  branches: [] as Array<{ id: string; account_id: string; name: string; is_active: boolean }>,
  audits: [] as Array<Record<string, unknown>>,
  numberWrites: [] as unknown[][],
  leadWrites: [] as unknown[][],
}))
const order = ['viewer', 'agent', 'supervisor', 'admin', 'owner']

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error { readonly status = 403 }
  return {
    requireRole: (min: string) => {
      if (order.indexOf(h.role) < order.indexOf(min)) throw new ForbiddenError('No access')
      return Promise.resolve({ userId: 'u1', accountId: 'acc-1', role: h.role })
    },
    assertPageAccess: () => {},
    toErrorResponse: (e: { message?: string; status?: number }) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}), audit: (_c: unknown, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() } }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (_c: unknown, _a: string, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() } }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    branch: {
      findMany: async ({ where }: { where: { account_id: string } }) => h.branches.filter((b) => b.account_id === where.account_id),
      findFirst: async ({ where }: { where: { id?: string; account_id: string; is_active?: boolean; name?: { equals: string }; NOT?: { id: string } } }) =>
        h.branches.find((b) => b.account_id === where.account_id
          && (where.id === undefined || b.id === where.id)
          && (where.is_active === undefined || b.is_active === where.is_active)
          && (!where.name || b.name.toLowerCase() === where.name.equals.toLowerCase())
          && (!where.NOT || b.id !== where.NOT.id)) ?? null,
      create: async ({ data }: { data: { account_id: string; name: string } }) => { const b = { id: MINE, is_active: true, ...data }; h.branches.push(b); return b },
      updateMany: async ({ where, data }: { where: { id: string; account_id: string }; data: Record<string, unknown> }) => {
        const b = h.branches.find((x) => x.id === where.id && x.account_id === where.account_id)
        if (b) Object.assign(b, data)
        return { count: b ? 1 : 0 }
      },
    },
    $queryRaw: async (...a: unknown[]) => { h.numberWrites.push(a); h.leadWrites.push(a); return [{ own: null, from_number: null, counted: null, numbers: 1, id: 'x', previous: null }] },
  },
}))

import { GET, POST } from './route'
import { PATCH } from './[id]/route'
import { PUT as PUT_NUMBER } from '../whatsapp/numbers/[id]/branch/route'
import { PUT as PUT_LEAD } from '../leads/[id]/branch/route'

const json = (body: unknown) => new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify(body) })
const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

beforeEach(() => {
  h.role = 'owner'; h.audits = []; h.numberWrites = []; h.leadWrites = []
  h.branches = [
    { id: MINE, account_id: 'acc-1', name: 'North', is_active: true },
    { id: OTHER, account_id: 'acc-2', name: 'Elsewhere', is_active: true },
  ]
})

describe('branches', () => {
  it('lists only this business; an agent is refused, a supervisor may list', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    h.role = 'supervisor'
    const res = await GET()
    expect((await res.json()).branches.map((b: { id: string }) => b.id)).toEqual([MINE])
  })

  it('only admins create; names are trimmed, limited and unique ignoring capitals', async () => {
    h.role = 'supervisor'
    expect((await POST(json({ name: 'East' }))).status).toBe(403)
    h.role = 'admin'
    expect((await POST(json({ name: '  ' }))).status).toBe(400)
    expect((await POST(json({ name: 'x'.repeat(81) }))).status).toBe(400)
    expect((await POST(json({ name: ' north ' }))).status).toBe(409)
    const ok = await POST(json({ name: '  East   side ', account_id: 'acc-2', is_active: false }))
    expect(ok.status).toBe(201)
    expect(h.branches.at(-1)).toMatchObject({ account_id: 'acc-1', name: 'East side', is_active: true })
    expect(h.audits).toHaveLength(1)
  })

  it("renames and switches off only this business's branch; another business's id is not found", async () => {
    expect((await PATCH(json({ name: 'Central' }), ctx(OTHER))).status).toBe(404)
    expect(h.branches.find((b) => b.id === OTHER)?.name).toBe('Elsewhere')
    expect((await PATCH(json({ is_active: false }), ctx(MINE))).status).toBe(200)
    expect(h.branches[0].is_active).toBe(false)
    expect((await PATCH(json({ is_active: 'no' }), ctx(MINE))).status).toBe(400)
    expect((await PATCH(json({ name: 'ELSEWHERE' }), ctx(MINE))).status).toBe(200) // other business's name is no clash
  })

  it('a number takes only an active branch of this business (or none)', async () => {
    h.role = 'supervisor'
    expect((await PUT_NUMBER(json({ branch_id: MINE }), ctx(NUM))).status).toBe(403)
    h.role = 'admin'
    expect((await PUT_NUMBER(json({ branch_id: OTHER }), ctx(NUM))).status).toBe(400)
    expect(h.numberWrites).toHaveLength(0)
    h.branches[0].is_active = false
    expect((await PUT_NUMBER(json({ branch_id: MINE }), ctx(NUM))).status).toBe(400)
    h.branches[0].is_active = true
    expect((await PUT_NUMBER(json({ branch_id: MINE }), ctx(NUM))).status).toBe(200)
    expect((await PUT_NUMBER(json({ branch_id: null }), ctx(NUM))).status).toBe(200)
    expect(h.numberWrites).toHaveLength(2)
  })

  it('a supervisor sets a lead branch from this business only; an agent cannot', async () => {
    h.role = 'agent'
    expect((await PUT_LEAD(json({ branch_id: MINE }), ctx(LEAD))).status).toBe(403)
    h.role = 'supervisor'
    expect((await PUT_LEAD(json({ branch_id: OTHER }), ctx(LEAD))).status).toBe(400)
    expect((await PUT_LEAD(json({ branch_id: 'not-a-uuid' }), ctx(LEAD))).status).toBe(400)
    expect((await PUT_LEAD(json({}), ctx(LEAD))).status).toBe(400)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const L1 = '44444444-4444-4444-8444-444444444444'
const BR = '11111111-1111-4111-8111-111111111111'
const h = vi.hoisted(() => ({ pageOk: true, rows: [] as unknown[], reads: 0, writes: 0, audits: [] as unknown[] }))
vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error { readonly status = 403 }
  return {
    requireRole: () => Promise.resolve({ userId: 'u1', accountId: 'acc-1', role: 'supervisor' }),
    assertPageAccess: () => { if (!h.pageOk) throw new ForbiddenError('You do not have access to this section.') },
    toErrorResponse: (e: { message?: string; status?: number }) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}), audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() } }))
vi.mock('@/lib/db', () => ({
  prisma: {
    branch: { findFirst: async () => ({ id: BR, name: 'North', is_active: true }) },
    $queryRaw: (s: TemplateStringsArray) => {
      if (/UPDATE leads/.test(s.join('?'))) { h.writes++; return Promise.resolve(h.rows) }
      h.reads++
      return Promise.resolve([{ own: null, from_number: null, counted: null, has_number: true }])
    },
  },
}))
import { GET, PUT } from './route'

const ctx = { params: Promise.resolve({ id: L1 }) }
const put = (b: unknown) => PUT(new NextRequest('http://x/api/leads/x/branch', { method: 'PUT', body: JSON.stringify(b) }), ctx)
beforeEach(() => { h.pageOk = true; h.rows = []; h.reads = 0; h.writes = 0; h.audits = [] })

describe('/api/leads/[id]/branch page access', () => {
  it('a supervisor without access to /leads gets 403 on GET and PUT, and nothing is read or written', async () => {
    h.pageOk = false
    expect((await GET(new NextRequest('http://x/api/leads/x/branch'), ctx)).status).toBe(403)
    expect((await put({ branch_id: BR })).status).toBe(403)
    expect(h.reads + h.writes).toBe(0)
  })
  it('with access it works', async () => {
    expect((await GET(new NextRequest('http://x/api/leads/x/branch'), ctx)).status).toBe(200)
  })
})

describe('PUT /api/leads/[id]/branch counts only a real change', () => {
  it('a lead already in that branch answers ok, changed false, and writes no audit line', async () => {
    h.rows = []
    const res = await put({ branch_id: BR })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, changed: false })
    expect(h.audits).toHaveLength(0)
  })
  it('a real change is audited with the previous branch', async () => {
    h.rows = [{ id: L1, previous: null, next: BR, no_number: false }]
    expect(await (await put({ branch_id: BR })).json()).toMatchObject({ ok: true, changed: true })
    expect(h.audits).toHaveLength(1)
  })
  it('GET says whether the lead has a number', async () => {
    expect(await (await GET(new NextRequest('http://x/api/leads/x/branch'), ctx)).json()).toMatchObject({ has_number: true })
  })
})

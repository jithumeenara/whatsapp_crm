import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const MINE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const L1 = '33333333-3333-4333-8333-333333333333'

const h = vi.hoisted(() => ({ role: 'supervisor' as string, writes: [] as unknown[][], audits: [] as Array<Record<string, unknown>> }))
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
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    branch: { findFirst: async ({ where }: { where: { id: string; account_id: string; is_active: boolean } }) => (where.id === MINE && where.account_id === 'acc-1' && where.is_active ? { id: MINE, name: 'North', is_active: true } : null) },
    $queryRaw: async (...a: unknown[]) => { h.writes.push(a); return [{ id: 'x', previous: null }, { id: 'y', previous: null }] },
  },
}))

import { POST } from './route'
const post = (b: unknown) => POST(new NextRequest('http://x/api/leads/bulk-branch', { method: 'POST', body: JSON.stringify(b) }))

beforeEach(() => { h.role = 'supervisor'; h.writes = []; h.audits = [] })

describe('POST /api/leads/bulk-branch', () => {
  it('an agent is refused', async () => {
    h.role = 'agent'
    expect((await post({ ids: [L1], branch_id: MINE })).status).toBe(403)
    expect(h.writes).toEqual([])
  })
  it('a branch of another business, or a switched-off one, is refused and nothing is written', async () => {
    expect((await post({ ids: [L1], branch_id: OTHER })).status).toBe(400)
    expect((await post({ ids: [L1], branch_id: 'nope' })).status).toBe(400)
    expect(h.writes).toEqual([])
  })
  it('bad lists are refused', async () => {
    expect((await post({ ids: [], branch_id: MINE })).status).toBe(400)
    expect((await post({ ids: ['x'], branch_id: MINE })).status).toBe(400)
    expect((await post({ ids: Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`), branch_id: MINE })).status).toBe(400)
    expect((await post({ ids: [L1] })).status).toBe(400)
  })
  it('sets the branch (or clears it), reports how many changed, and is audited', async () => {
    const res = await post({ ids: [L1, L1], branch_id: MINE })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ updated: 2 })
    expect((await post({ ids: [L1], branch_id: null })).status).toBe(200)
    expect(h.writes).toHaveLength(2)
    expect(h.audits).toHaveLength(2)
  })
})

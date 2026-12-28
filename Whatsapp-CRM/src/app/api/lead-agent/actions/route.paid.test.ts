import { describe, expect, it, vi } from 'vitest'

// Step 7d-3: a paid link says so, and Mark won suggestions are listed on the lead card.
const h = vi.hoisted(() => ({ payload: {} as Record<string, unknown>, action: 'payment_link', where: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'owner' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: () => Promise.resolve([{ id: 'l1', title: 'Anu' }]) },
    leadFakeFlag: { findFirst: () => Promise.resolve(null) },
    leadAgentAction: {
      findMany: (a: { where: Record<string, unknown> }) => {
        h.where.push(a.where)
        return Promise.resolve([{ id: 'a1', lead_id: 'l1', action: h.action, status: 'sent', reason: 'x', payload: h.payload, created_at: new Date() }])
      },
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'
const LEAD = '11111111-2222-4333-8444-555555555555'
const first = async (q = '') => (await (await GET(new NextRequest(`http://x/api/lead-agent/actions${q}`))).json()).items[0]

describe('step 7d-3 in the list', () => {
  it('a paid link says so; an unpaid one does not', async () => {
    h.action = 'payment_link'
    h.payload = { amount: 500, description: 'x', source: { type: 'catalog', label: 'x' }, paid: true }
    expect((await first()).payment.paid).toBe(true)
    h.payload = { amount: 500, description: 'x', source: { type: 'catalog', label: 'x' }, paid: 'yes' }
    expect((await first()).payment).not.toHaveProperty('paid')
  })
  it('Mark won suggestions are listed on the lead card', async () => {
    h.where = []
    await first(`?lead_id=${LEAD}`)
    expect((h.where.at(-1)?.action as { in: string[] }).in).toContain('mark_won')
  })
})

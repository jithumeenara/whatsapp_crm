import { describe, expect, it, vi } from 'vitest'

// Step 7d-2: payment-link cards are listed (lead card and the drafts list) with only the fields the screen shows.
const h = vi.hoisted(() => ({ payload: {} as Record<string, unknown>, where: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'owner' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: () => Promise.resolve([{ id: 'l1', title: 'Anu' }]) },
    leadAgentAction: {
      findMany: (a: { where: Record<string, unknown> }) => {
        h.where.push(a.where)
        return Promise.resolve([{ id: 'a1', lead_id: 'l1', action: 'payment_link', status: 'draft', reason: 'wants to pay', payload: h.payload, created_at: new Date() }])
      },
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'
const first = async () => (await (await GET(new NextRequest('http://x/api/lead-agent/actions'))).json()).items[0]

describe('payment link cards in the list', () => {
  it('the drafts list includes payment cards', async () => {
    h.payload = {}
    h.where = []
    await first()
    expect(h.where.at(-1)?.action).toEqual({ in: ['draft_message', 'payment_link'] })
  })

  it('amount, what for and where the amount came from; nothing else of the payload', async () => {
    h.payload = {
      amount: 85000, currency: 'INR', description: 'GNM nursing fee', source: { type: 'knowledge', label: 'Fees' },
      conversation_id: 'c1', reference_id: 'wa-1', payment_id: 'p1', secret: 'x',
    }
    const i = await first()
    expect(i.payment).toEqual({ amount: 85000, description: 'GNM nursing fee', source: 'knowledge', source_label: 'Fees', source_line: '' })
    expect(JSON.stringify(i)).not.toMatch(/secret|wa-1|p1|c1/)
  })

  it('a bad stored amount or source is not passed on', async () => {
    h.payload = { amount: 'lots', description: 5, source: { type: 'model', label: 9 } }
    expect((await first()).payment).toEqual({ amount: null, description: '', source: null, source_label: '', source_line: '' })
  })
})

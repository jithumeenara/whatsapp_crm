import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7d-2: approving a payment link through the decisions route.
const h = vi.hoisted(() => ({
  mode: 'assist',
  approvePayment: vi.fn(),
  approveDraft: vi.fn(async () => ({ sent: true })),
  audits: [] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'agent' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => Response.json({}, { status: 429 }) }))
vi.mock('@/lib/audit', () => ({ audit: (_c: unknown, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/lead-agent/decide', async (orig) => ({
  ...(await orig<typeof import('@/lib/lead-agent/decide')>()),
  approvePayment: h.approvePayment,
  approveDraft: h.approveDraft,
}))

import { NextRequest } from 'next/server'
import { PATCH } from './route'
import { DecideError } from '@/lib/lead-agent/decide'

const ID = '11111111-2222-4333-8444-555555555555'
const call = (body: unknown, id = ID) =>
  PATCH(new NextRequest(`http://x/api/lead-agent/actions/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.mode = 'assist'; h.audits = []
  h.approvePayment.mockReset()
  h.approvePayment.mockImplementation(async () => ({ sent: true, referenceId: 'wa-1', paymentId: 'p1', gateway: 'phonepe', amount: 500, edited: false }))
})

describe('PATCH a payment link', () => {
  it('approve with kind payment goes to approvePayment with the caller scope and amount; audited; ids not returned', async () => {
    const res = await call({ decision: 'approve', kind: 'payment', amount: 500 })
    expect(res.status).toBe(200)
    expect(h.approvePayment).toHaveBeenCalledWith('acc', ID, { userId: 'me', role: 'agent' }, 500)
    expect(h.approveDraft).not.toHaveBeenCalled()
    expect(h.audits.map((a) => a.action)).toEqual(['payment.link_created', 'record.updated'])
    expect(JSON.stringify(await res.json())).not.toMatch(/wa-1|p1/)
  })

  it('no amount = the amount shown; a non-number amount is passed as NaN so it is refused', async () => {
    await call({ decision: 'approve', kind: 'payment' })
    expect(h.approvePayment).toHaveBeenLastCalledWith('acc', ID, expect.anything(), null)
    await call({ decision: 'approve', kind: 'payment', amount: '500' })
    expect(Number.isNaN(h.approvePayment.mock.calls.at(-1)?.[3])).toBe(true)
  })

  it('a refusal comes back with its status and words, and nothing is audited as sent', async () => {
    h.approvePayment.mockImplementation(async () => { throw new DecideError('Enter an amount above zero.', 400) })
    const res = await call({ decision: 'approve', kind: 'payment', amount: -1 })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/amount/)
    expect(h.audits).toEqual([])
  })

  it('agent off: refused; a bad id: not found', async () => {
    h.mode = 'off'
    expect((await call({ decision: 'approve', kind: 'payment' })).status).toBe(409)
    h.mode = 'assist'
    expect((await call({ decision: 'approve', kind: 'payment' }, 'not-a-uuid')).status).toBe(404)
    expect(h.approvePayment).not.toHaveBeenCalled()
  })
})

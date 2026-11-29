import { describe, expect, it, vi } from 'vitest'

// Admin only; reads for the caller's own account.

const h = vi.hoisted(() => ({ role: 'admin', asked: [] as string[] }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role !== 'admin') throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: 'acc', userId: 'me', role: 'admin' }
  },
  toErrorResponse: (e: { status?: number }) => new Response('{}', { status: e?.status ?? 500 }),
}))
vi.mock('@/lib/ai/alert-status', () => ({
  alertStatus: async (acc: string) => { h.asked.push(acc); return { whatsapp_problem: null, last: null } },
}))

import { GET } from './route'

describe('alert status', () => {
  it('reads the caller’s own account', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(h.asked).toEqual(['acc'])
  })

  it('only admins may read it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
  })
})

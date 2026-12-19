import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Hours for customers (S6): admins only, own workspace, the same checks
 *  as a member's rota, only known fields kept, audited, honest about 238. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; hours: unknown }>,
  audits: 0,
  column: true,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'agent') throw Object.assign(new Error('Forbidden'), { status: 403 })
    return { userId: 'u1', accountId: 'acc-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => { h.audits += 1 } }))
vi.mock('@/lib/ai/company-profile', () => ({ loadCompanyProfile: async () => ({ timezone: 'Asia/Kolkata' }) }))
vi.mock('@/lib/ai/customer-hours-store', () => ({
  customerHoursFor: async () => (h.saved.at(-1)?.hours as never) ?? null,
  setCustomerHours: async (account: string, hours: unknown) => {
    if (!h.column) return false
    h.saved.push({ account, hours })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const day = (mode: string, from = '09:00', to = '13:00') => ({ mode, from, to })
const week = { mon: day('full'), tue: day('full'), wed: day('full'), thu: day('full'), fri: day('full'), sat: day('full'), sun: day('off') }
const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }))

beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/customer-hours', () => {
  it('an agent can neither read nor change them', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect((await put({ hours: { timezone: 'Asia/Kolkata', week } })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('refuses bad hours with the reason', async () => {
    expect((await put('nope')).status).toBe(400)
    expect((await put({})).status).toBe(400)
    expect((await put({ hours: { timezone: 'Mars/Base', week } })).status).toBe(400)
    const same = await put({ hours: { timezone: 'Asia/Kolkata', week: { ...week, mon: day('full', '09:00', '09:00') } } })
    expect(same.status).toBe(400)
    expect((await same.json()).error).toMatch(/Monday starts and ends at the same time/)
    expect((await put({ hours: 'x'.repeat(9000) })).status).toBe(413)
    expect(h.saved).toHaveLength(0)
  })

  it("saves only the timezone and the week, to the caller's workspace, and audits it", async () => {
    const res = await put({ hours: { timezone: 'Asia/Kolkata', week, account_id: 'other', extra: 1 }, account_id: 'other' })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', hours: { timezone: 'Asia/Kolkata', week } }])
    expect(h.audits).toBe(1)
    const body = await (await GET()).json()
    expect(body.now.summary).toMatch(/Mon–Sat/)
  })

  it('null clears them', async () => {
    expect((await put({ hours: null })).status).toBe(200)
    expect(h.saved).toEqual([{ account: 'acc-1', hours: null }])
  })

  it('says plainly when the server lacks migration 238', async () => {
    h.column = false
    const res = await put({ hours: { timezone: 'Asia/Kolkata', week } })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/migration 238/)
    expect(h.audits).toBe(0)
  })
})

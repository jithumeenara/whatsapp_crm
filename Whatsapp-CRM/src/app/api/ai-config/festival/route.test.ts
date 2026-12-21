import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FestivalSettings } from '@/lib/ai/greeting-days'

/** Festival greetings (human-like AI plan 2b): admins only, every field
 *  checked on the server, own workspace, audited, and an honest error when
 *  migration 230 is missing. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; settings: FestivalSettings }>,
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
vi.mock('@/lib/ai/company-profile', () => ({ loadCompanyProfile: async () => ({ country: 'India', state: 'Kerala', timezone: 'Asia/Kolkata' }) }))
vi.mock('@/lib/ai/reply-style-store', () => ({
  festivalSettingsFor: async () => h.saved.at(-1)?.settings ?? { on: false, days: {}, custom: [] },
  setFestivalSettings: async (account: string, settings: FestivalSettings) => {
    if (!h.column) return false
    h.saved.push({ account, settings })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/festival', () => {
  it('an agent cannot change it', async () => {
    h.role = 'agent'
    expect((await put({ on: true })).status).toBe(403)
    expect((await GET()).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('refuses unknown days, bad dates, empty or long names and too many days', async () => {
    const bad = [
      null,
      { on: 'yes' },
      { on: true, days: [{ key: 'my-birthday', on: true }] },
      { on: true, days: [{ key: 'christmas-2026', on: true, date: '2026-02-30' }] },
      { on: true, days: [{ key: 'christmas-2026', on: 'true' }] },
      { on: true, custom: [{ name: '  ', date: '2027-03-01' }] },
      { on: true, custom: [{ name: 'x'.repeat(61), date: '2027-03-01' }] },
      { on: true, custom: [{ name: 'Shop birthday', date: 'tomorrow' }] },
      { on: true, custom: Array.from({ length: 21 }, (_, i) => ({ name: `Day ${i}`, date: '2027-03-01' })) },
    ]
    for (const body of bad) expect((await put(body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(400)
    expect(h.saved).toHaveLength(0)
  })

  it("saves to the caller's workspace, copies only known fields and audits it", async () => {
    const res = await put({
      on: true,
      account_id: 'other',
      days: [{ key: 'onam-2027', on: true, date: '2027-09-12', extra: 'x' }],
      custom: [{ name: '<b>Shop</b> birthday', date: '2027-03-01', key: 'new-year-2027', role: 'owner' }],
    })
    expect(res.status).toBe(200)
    expect(h.saved).toHaveLength(1)
    const { account, settings } = h.saved[0]
    expect(account).toBe('acc-1')
    expect(settings.on).toBe(true)
    expect(settings.days['onam-2027']).toEqual({ on: true, date: '2027-09-12' })
    expect(settings.custom).toHaveLength(1)
    expect(settings.custom[0].name).toBe('bShop/b birthday')
    expect(settings.custom[0].key).toMatch(/^own-/) // a built-in key cannot be borrowed
    expect(Object.keys(settings.custom[0]).sort()).toEqual(['date', 'key', 'name', 'on'])
    expect(h.audits).toBe(1)
    const view = await res.json()
    expect(view).toMatchObject({ on: true, ready: true, region: expect.stringContaining('Kerala') })
    expect(Array.isArray(view.days)).toBe(true)
  })

  it('keeps days the screen did not send', async () => {
    await put({ on: true, days: [{ key: 'onam-2027', on: true, date: '2027-09-12' }] })
    await put({ on: false })
    expect(h.saved.at(-1)?.settings.days['onam-2027']).toEqual({ on: true, date: '2027-09-12' })
  })

  it('says so plainly when the database is not updated yet', async () => {
    h.column = false
    const res = await put({ on: true })
    expect(res.status).toBe(409)
    expect(h.audits).toBe(0)
  })
})

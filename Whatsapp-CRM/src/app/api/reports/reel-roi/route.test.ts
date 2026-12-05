import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * GET /api/reports/reel-roi. Money per post is for people who run the
 * team: supervisors and above, with the Reports page. The account always
 * comes from the session, and the period is the business's own days.
 */

const h = vi.hoisted(() => ({
  role: 'supervisor' as string,
  pageOk: true,
  userId: 'u1',
  calls: [] as Array<Record<string, any>>,
}))

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error { readonly status = 403 }
  const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }
  return {
    ForbiddenError,
    requireRole: (min: string) => {
      if ((rank[h.role] ?? 0) < (rank[min] ?? 99)) throw new ForbiddenError('This action requires a higher role')
      return Promise.resolve({ userId: h.userId, accountId: 'acc-1', role: h.role })
    },
    assertPageAccess: (_ctx: unknown, page: string) => {
      if (!h.pageOk || page !== '/reports') throw new ForbiddenError('No access to this section')
    },
    toErrorResponse: (e: any) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/db', () => ({ prisma: { account: { findUnique: () => Promise.resolve({ default_currency: 'INR' }) } } }))
vi.mock('@/lib/reports/reel-roi-meta', () => ({ loadReelMeta: () => Promise.resolve({ map: new Map(), notes: [] }) }))
vi.mock('@/lib/reports/reel-roi', () => ({
  MAX_POSTS: 100,
  loadLedger: (a: Record<string, any>) => {
    h.calls.push(a)
    return Promise.resolve({ currency: a.currency, attributionDays: 30, rows: [], totals: {}, gateAvailable: false })
  },
}))

import { GET } from './route'

const get = (qs: string) => GET(new NextRequest(`http://x/api/reports/reel-roi?${qs}`))

beforeEach(() => {
  h.role = 'supervisor'
  h.pageOk = true
  h.userId = `u-${Math.random()}`
  h.calls = []
})

describe('GET /api/reports/reel-roi', () => {
  it('refuses viewers and agents, whatever they ask for', async () => {
    for (const role of ['viewer', 'agent']) {
      h.role = role
      expect((await get('period=month&accountId=acc-1')).status).toBe(403)
    }
    expect(h.calls).toHaveLength(0)
  })

  it('refuses a supervisor without the Reports page', async () => {
    h.pageOk = false
    expect((await get('period=month')).status).toBe(403)
    expect(h.calls).toHaveLength(0)
  })

  it('serves supervisors and above, always for their own account and in the business currency', async () => {
    for (const role of ['supervisor', 'admin', 'owner']) {
      h.role = role
      expect((await get('period=week&accountId=other&account_id=other')).status).toBe(200)
    }
    expect(h.calls.every((c) => c.accountId === 'acc-1' && c.currency === 'INR')).toBe(true)
  })

  it('reads custom dates as whole days in the business time zone', async () => {
    const res = await get('period=custom&from=2026-11-01&to=2026-11-10')
    expect(res.status).toBe(200)
    // Midnight 1 Nov in Asia/Kolkata (+05:30) is 18:30 UTC on 31 Oct.
    expect(h.calls[0].from.toISOString()).toBe('2026-10-31T18:30:00.000Z')
    expect(h.calls[0].to.toISOString()).toBe('2026-11-10T18:30:00.000Z')
    const body = await res.json()
    expect(body.period).toMatchObject({ firstDay: '2026-11-01', lastDay: '2026-11-10', timeZone: 'Asia/Kolkata' })
    expect(body.attribution).toBe('first_comment')
  })

  it('refuses bad periods, channels and limits with plain words', async () => {
    for (const qs of [
      'period=year', 'period=custom&from=2026-11-10&to=2026-11-01', 'period=custom&from=x&to=y',
      'channel=tiktok', 'limit=0', 'limit=101', 'limit=abc', 'limit=2.5',
    ]) {
      const res = await get(qs)
      expect(res.status, qs).toBe(400)
      expect((await res.json()).error, qs).toMatch(/^[A-Z]/)
    }
    expect(h.calls).toHaveLength(0)
  })

  it('passes a valid channel and limit through', async () => {
    await get('period=month&channel=facebook&limit=25')
    expect(h.calls[0]).toMatchObject({ channel: 'facebook', limit: 25 })
  })

  it('is rate limited per person', async () => {
    let last = 200
    for (let i = 0; i < 25; i++) last = (await get('period=month')).status
    expect(last).toBe(429)
  })
})

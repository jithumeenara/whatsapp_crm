import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Bug: the Dashboard agent card disagreed with Reports: won/lost were credited
// to the current assignee, a lead lost and later won counted as both, closed
// state and hidden leads were ignored, and everyone with a profile appeared.
// It must use the Reports definitions (summary.ts agents()).

type Lead = { id: string; assigned_to: string | null; closed_by: string | null; status: string; is_hidden: boolean; converted_at: Date | null; lost_at: Date | null }
const h = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  return { leads: [] as Lead[], profiles: [] as Array<{ user_id: string; full_name: string; account_role: string }>, firstCall: null as Date | null, calls: [] as Array<{ user_id: string; lead_id: string; metadata: unknown }> }
})

vi.mock('@/auth', () => ({ auth: async () => null }))
vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return { ...actual, requireRole: async () => ({ accountId: 'acc', userId: 'boss', role: 'owner' }) }
})
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))

const matches = (v: unknown, cond: unknown): boolean => {
  if (cond === undefined) return true
  if (cond === null) return v === null
  if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
    const c = cond as { in?: unknown[]; gte?: Date }
    if (c.in && !c.in.includes(v)) return false
    if (c.gte && !(v instanceof Date && v >= c.gte)) return false
    return true
  }
  return v === cond
}

vi.mock('@/lib/db', () => ({
  prisma: {
    profile: {
      findMany: async (a: { where: { account_role?: { in: string[] } } }) =>
        h.profiles.filter((p) => !a.where.account_role || a.where.account_role.in.includes(p.account_role)),
    },
    lead: {
      groupBy: async (a: { by: string[]; where: Record<string, unknown> }) => {
        const rows = h.leads.filter((l) => Object.entries(a.where).every(([k, c]) => k === 'account_id' || matches((l as Record<string, unknown>)[k], c)))
        const key = a.by[0]
        const counts = new Map<string | null, number>()
        for (const r of rows) counts.set((r as Record<string, unknown>)[key] as string | null, (counts.get((r as Record<string, unknown>)[key] as string | null) ?? 0) + 1)
        return [...counts].map(([k, n]) => ({ [key]: k, _count: { _all: n } }))
      },
    },
    leadActivity: {
      findMany: async () => h.calls,
      findFirst: async () => (h.firstCall ? { created_at: h.firstCall } : null),
    },
  },
}))

import { GET } from './route'

const now = new Date()
const lead = (over: Partial<Lead>): Lead => ({ id: 'l', assigned_to: null, closed_by: null, status: 'closed', is_hidden: false, converted_at: null, lost_at: null, ...over })
const get = async () => (await GET(new NextRequest('http://x/api/dashboard/performance?days=7'))).json()

beforeEach(() => {
  h.firstCall = null
  h.calls = []
  h.profiles = [
    { user_id: 'A', full_name: 'Asha', account_role: 'agent' },
    { user_id: 'B', full_name: 'Bala', account_role: 'agent' },
    { user_id: 'V', full_name: 'Vera', account_role: 'viewer' },
    { user_id: 'boss', full_name: 'Boss', account_role: 'owner' },
  ]
  h.leads = []
})

describe('dashboard performance uses the Reports definitions', () => {
  it('credits the person who closed the lead, not the current assignee', async () => {
    h.leads = [lead({ id: '1', assigned_to: 'B', closed_by: 'A', converted_at: now })]
    const body = await get()
    const by = (id: string) => body.team.find((r: { user_id: string }) => r.user_id === id)
    expect(by('A')?.won).toBe(1)
    expect(by('B')).toBeUndefined() // nothing to show, so left out
  })

  it('credits the assignee when nobody is recorded as the closer', async () => {
    h.leads = [lead({ id: '1', assigned_to: 'B', closed_by: null, converted_at: now })]
    const body = await get()
    expect(body.team.find((r: { user_id: string }) => r.user_id === 'B').won).toBe(1)
  })

  it('counts a lead lost and later won once, as won', async () => {
    h.leads = [lead({ id: '1', assigned_to: 'A', closed_by: 'A', converted_at: now, lost_at: now })]
    const a = (await get()).team.find((r: { user_id: string }) => r.user_id === 'A')
    expect(a.won).toBe(1)
    expect(a.lost).toBe(0)
  })

  it('counts a plain loss, but not a hidden or reopened lead', async () => {
    h.leads = [
      lead({ id: '1', assigned_to: 'A', closed_by: 'A', lost_at: now }),
      lead({ id: '2', assigned_to: 'A', closed_by: 'A', lost_at: now, is_hidden: true }),
      lead({ id: '3', assigned_to: 'A', closed_by: 'A', lost_at: now, status: 'open' }),
    ]
    expect((await get()).team.find((r: { user_id: string }) => r.user_id === 'A').lost).toBe(1)
  })

  it('lists only agent, supervisor, admin and owner roles', async () => {
    h.leads = [lead({ id: '1', assigned_to: 'V', closed_by: 'V', converted_at: now })]
    const ids = (await get()).team.map((r: { user_id: string }) => r.user_id)
    expect(ids).not.toContain('V')
  })

  it('leaves out people with nothing in the window', async () => {
    h.leads = [lead({ id: '1', assigned_to: 'A', closed_by: 'A', converted_at: now })]
    const ids = (await get()).team.map((r: { user_id: string }) => r.user_id)
    expect(ids).toEqual(['A'])
  })

  it('tells where call counting starts when the window begins before the first logged call', async () => {
    h.firstCall = new Date(now.getTime() + 24 * 3_600_000) // after the window start
    const body = await get()
    expect(body.callsCountedSince).toBe(h.firstCall.toISOString())
    h.firstCall = new Date(now.getTime() - 40 * 24 * 3_600_000) // long before the window
    expect((await get()).callsCountedSince).toBeNull()
  })
})

describe('calls note compares calendar days in the business zone', () => {
  it('no note when the first call is on the first day of the window, only later in that day', async () => {
    const first = await get() // learn since
    const since = new Date(first.since)
    h.firstCall = new Date(since.getTime() + 3 * 3_600_000)
    expect((await get()).callsCountedSince).toBeNull()
    h.firstCall = new Date(since.getTime() + 25 * 3_600_000)
    expect((await get()).callsCountedSince).toBe(h.firstCall.toISOString())
  })
  it('says no calls are recorded yet', async () => {
    h.firstCall = null
    expect((await get()).noCallsYet).toBe(true)
  })
})

describe('a failed first-call lookup', () => {
  it('does not claim that no calls are recorded', async () => {
    const db = (await import('@/lib/db')) as unknown as { prisma: { leadActivity: { findFirst: () => Promise<unknown> } } }
    const orig = db.prisma.leadActivity.findFirst
    db.prisma.leadActivity.findFirst = async () => { throw new Error('db down') }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await get()
    db.prisma.leadActivity.findFirst = orig
    expect(body.noCallsYet).toBe(false)
    expect(body.callsCountedSince).toBeNull()
  })
})

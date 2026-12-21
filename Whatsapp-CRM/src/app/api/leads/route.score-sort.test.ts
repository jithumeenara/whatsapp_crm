import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Leads list, Lead AI step 2: "Best score first". Only while the agent is
// on; the same filters choose the leads; agents never have hidden leads in
// the ordering; the screen is told when only the newest 5,000 were ordered
// or when the order was not available (then newest first, as before).

const h = vi.hoisted(() => ({
  role: 'admin',
  mode: 'assist',
  findMany: [] as Array<Record<string, unknown>>,
  matching: 3,
  page: ['b', 'a'] as string[] | null,
  pageArgs: [] as unknown[],
}))

vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: async () => ({ accountId: 'acc', userId: 'me', role: h.role }),
  assertPageAccess: () => {},
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/contacts/callable', () => ({ withCallablePhones: (x: unknown) => x }))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: async () => ({ mode: h.mode }) }))
vi.mock('@/lib/leads/lead-points-store', () => ({
  SORT_CAP: 5,
  pageByScore: async (...a: unknown[]) => { h.pageArgs.push(a); return h.page },
  storedPoints: async () => new Map([['a', 40], ['b', 80]]),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findMany: async (args: Record<string, unknown>) => {
        h.findMany.push(args)
        if ((args.select as Record<string, unknown> | undefined)?.id) {
          return Array.from({ length: h.matching }, (_, i) => ({ id: `m${i}` }))
        }
        const w = args.where as { id?: { in: string[] } }
        if (w.id) return [{ id: 'a', contact_id: null }, { id: 'b', contact_id: null }]
        return [{ id: 'a', contact_id: null }]
      },
      count: async () => 9,
    },
    $queryRaw: async () => [],
  },
}))

import { GET } from './route'

const get = async (q: string) => (await GET(new NextRequest(`http://x/api/leads?${q}`))).json()

beforeEach(() => {
  h.role = 'admin'
  h.mode = 'assist'
  h.findMany = []
  h.matching = 3
  h.page = ['b', 'a']
  h.pageArgs = []
})

describe('GET /api/leads?sort=score', () => {
  it('orders the page by the stored score and attaches it', async () => {
    const body = await get('tab=all&sort=score&page=0')
    expect(body.leads.map((l: { id: string }) => l.id)).toEqual(['b', 'a'])
    expect(body.leads[0].score_points).toBe(80)
    expect(body.score_sort).toBe('on')
    expect(body.total).toBe(9)
    expect(h.pageArgs[0]).toEqual(['acc', ['m0', 'm1', 'm2'], 0, 25])
  })

  it('an agent never has hidden leads in the ordering', async () => {
    h.role = 'agent'
    await get('tab=mine&sort=score')
    expect(h.findMany[0].where).toMatchObject({ account_id: 'acc', assigned_to: 'me', is_hidden: false })
  })

  it('past the cap: only the newest are ordered, and the screen is told', async () => {
    h.matching = 6
    const body = await get('tab=all&sort=score')
    expect((h.pageArgs[0] as unknown[])[1]).toHaveLength(5)
    expect(body.score_sort).toBe('capped')
    expect(body.total).toBe(5)
  })

  it('order not available: newest first as before, and the screen is told', async () => {
    h.page = null
    const body = await get('tab=all&sort=score')
    expect(body.score_sort).toBe('unavailable')
    expect(body.leads.map((l: { id: string }) => l.id)).toEqual(['a'])
  })

  it('Lead AI off: no scores, no score order', async () => {
    h.mode = 'off'
    const body = await get('tab=all&sort=score')
    expect(body.scores_on).toBe(false)
    expect(body.score_sort).toBeUndefined()
    expect(h.pageArgs).toHaveLength(0)
    expect(body.leads[0].score_points).toBeUndefined()
  })
})

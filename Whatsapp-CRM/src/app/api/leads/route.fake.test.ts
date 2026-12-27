import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Lead AI step 7b: in the pool a lead that may be fake goes to the bottom;
// the list marks it with its reasons, read only within the account; a failed
// lookup only loses the badge.

const h = vi.hoisted(() => ({
  findMany: [] as Array<Record<string, unknown>>,
  flagWhere: null as null | Record<string, unknown>,
  flagsFail: false,
  mode: 'assist',
  pageArgs: [] as unknown[][],
  orderFails: false,
}))

vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: async () => ({ accountId: 'acc', userId: 'me', role: 'admin' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/contacts/callable', () => ({ withCallablePhones: (x: unknown) => x }))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: async () => ({ mode: h.mode }) }))
vi.mock('@/lib/leads/lead-points-store', () => ({ SORT_CAP: 5, pageByScore: async (...a: unknown[]) => { h.pageArgs.push(a); return null }, storedPoints: async () => new Map() }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findMany: async (args: Record<string, unknown>) => {
        h.findMany.push(args)
        if (h.orderFails && Array.isArray(args.orderBy)) throw new Error('relation "lead_fake_flags" does not exist')
        return [{ id: 'a', contact_id: null }, { id: 'b', contact_id: null }]
      },
      count: async () => 2,
    },
    leadFakeFlag: {
      findMany: async (a: { where: Record<string, unknown> }) => {
        h.flagWhere = a.where
        if (h.flagsFail) throw new Error('no table')
        return [{ lead_id: 'b', reasons: ['The name looks like a test.'] }]
      },
    },
    $queryRaw: async () => [],
  },
}))

import { GET } from './route'

const get = async (q: string) => (await GET(new NextRequest(`http://x/api/leads?${q}`))).json()

beforeEach(() => { h.findMany = []; h.flagWhere = null; h.flagsFail = false; h.mode = 'assist'; h.pageArgs = []; h.orderFails = false })

describe('GET /api/leads, may be fake', () => {
  it('pool: flagged leads last, then newest first', async () => {
    await get('tab=new_pool')
    expect(h.findMany[0].orderBy).toEqual([{ fake_flag: { flagged_at: { sort: 'asc', nulls: 'first' } } }, { created_at: 'desc' }])
  })

  it('other tabs keep newest first', async () => {
    await get('tab=all')
    expect(h.findMany[0].orderBy).toEqual({ created_at: 'desc' })
  })

  it('the flagged lead carries its reasons; the lookup is scoped to the account and this page', async () => {
    const body = await get('tab=all')
    expect(h.flagWhere).toEqual({ account_id: 'acc', lead_id: { in: ['a', 'b'] }, flagged_at: { not: null } })
    expect(body.leads.find((l: { id: string }) => l.id === 'b').may_be_fake).toEqual(['The name looks like a test.'])
    expect(body.leads.find((l: { id: string }) => l.id === 'a').may_be_fake).toBeUndefined()
  })

  it('a failed lookup only loses the badge', async () => {
    h.flagsFail = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await get('tab=all')
    spy.mockRestore()
    expect(body.leads).toHaveLength(2)
    expect(body.leads[1].may_be_fake).toBeUndefined()
  })

  it('Lead AI off: no badge and the pool is newest first (nobody could clear it)', async () => {
    h.mode = 'off'
    const body = await get('tab=new_pool')
    expect(h.findMany[0].orderBy).toEqual({ created_at: 'desc' })
    expect(h.flagWhere).toBeNull()
    expect(body.leads.every((l: { may_be_fake?: unknown }) => l.may_be_fake === undefined)).toBe(true)
  })

  it('score sort in the pool also puts flagged leads last; other tabs do not ask for it', async () => {
    await get('tab=new_pool&sort=score')
    expect(h.pageArgs[0][4]).toBe(true)
    await get('tab=all&sort=score')
    expect(h.pageArgs[1]).toHaveLength(4)
  })

  it('code ahead of migration 248: the pool is listed newest first instead of failing', async () => {
    h.orderFails = true
    h.flagsFail = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const body = await get('tab=new_pool')
    spy.mockRestore()
    expect(body.leads).toHaveLength(2)
    expect(h.findMany.at(-1)?.orderBy).toEqual({ created_at: 'desc' })
  })
})

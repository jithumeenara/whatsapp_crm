import { beforeEach, describe, expect, it, vi } from 'vitest'

// Lead AI step 7c: a team member's consent change is conditional and recorded with who did it.
const h = vi.hoisted(() => ({
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  count: 1,
  raw: [] as Array<{ sql: string; values: unknown[] }>,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: h.count }) },
      // staffSetConsent: a conditional update; no match is P2025.
      update: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return h.count ? Promise.resolve({ id: 'c1' }) : Promise.reject(Object.assign(new Error('not found'), { code: 'P2025' })) },
    },
    $executeRaw: (q: { sql: string; values: unknown[] }) => { h.raw.push({ sql: q.sql, values: q.values }); return Promise.resolve(1) },
  },
}))

import { logConsent, setMarketingConsent, staffSetConsent } from './opt-out'

const AT = new Date('2026-12-27T10:00:00Z')
beforeEach(() => { h.updates = []; h.count = 1; h.raw = [] })

describe('staffSetConsent', () => {
  it('stopping: only from the status the person saw, in the account; recorded with who', async () => {
    expect(await staffSetConsent({ accountId: 'acc', contactId: 'c1', status: 'opted_out', from: 'opted_in', userId: 'u1', at: AT })).toBe(true)
    expect(h.updates[0].where).toEqual({ id: 'c1', account_id: 'acc', opt_in_status: 'opted_in' })
    expect(h.updates[0].data).toMatchObject({ opt_in_status: 'opted_out', opted_out_at: AT, opt_in_source: 'staff' })
    expect(h.raw[0].sql).toContain('changed_by')
    expect(h.raw[0].values).toEqual(expect.arrayContaining(['acc', 'c1', 'opted_out', 'staff', AT, 'u1']))
  })

  it('agreeing clears the stop time', async () => {
    await staffSetConsent({ accountId: 'acc', contactId: 'c1', status: 'opted_in', from: 'opted_out', userId: 'u1', at: AT })
    expect(h.updates[0].data).toMatchObject({ opt_in_status: 'opted_in', opt_in_at: AT, opted_out_at: null })
    expect(h.raw[0].values).toContain('opted_in')
  })

  it('through an API key: recorded as an integration, with no person', async () => {
    await staffSetConsent({ accountId: 'acc', contactId: 'c1', status: 'opted_out', from: 'unknown', userId: 'creator', source: 'api', at: AT })
    expect(h.updates[0].data).toMatchObject({ opt_in_source: 'api' })
    expect(h.raw[0].sql).not.toContain('changed_by')
    expect(h.raw[0].values).not.toContain('creator')
    expect(h.raw[0].values).toContain('api')
  })

  it('the status changed meanwhile (or twice is once): no change, no record', async () => {
    h.count = 0
    expect(await staffSetConsent({ accountId: 'acc', contactId: 'c1', status: 'opted_out', from: 'opted_in', userId: 'u1', at: AT })).toBe(false)
    expect(h.raw).toEqual([])
  })
})

describe('logConsent', () => {
  it('a customer\'s own change has no changed_by; the contact is read within the account', async () => {
    await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'stop', source: 'stop_keyword', at: AT })
    expect(h.raw[0].sql).not.toContain('changed_by')
    expect(h.raw[0].sql).toContain('c.account_id = ?::uuid')
  })

  it('never throws: a missing column only loses the history line', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { prisma } = await import('@/lib/db')
    const orig = prisma.$executeRaw
    ;(prisma as unknown as { $executeRaw: () => Promise<never> }).$executeRaw = () => Promise.reject(new Error('column "changed_by" does not exist'))
    await expect(logConsent('acc', 'c1', 'opted_out', 'merge', AT, 'u1')).resolves.toBeUndefined()
    ;(prisma as unknown as { $executeRaw: typeof orig }).$executeRaw = orig
    spy.mockRestore()
  })
})

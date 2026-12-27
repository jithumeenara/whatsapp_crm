import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7b: the "May be fake" rules, and how a check is saved.
const h = vi.hoisted(() => ({
  row: null as null | { cleared_at: Date | null; flagged_at: Date | null; reasons: string[] },
  creates: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  createError: null as null | { code: string },
  updateCount: 1,
  countWhere: null as null | Record<string, unknown>,
  flagFindMany: null as null | Record<string, unknown>,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findFirst: (a: { where: Record<string, unknown> }) => {
        expect(a.where).toMatchObject({ id: 'l1', account_id: 'acc' })
        return Promise.resolve({ contact_id: 'c1', person_id: 'p2', created_at: new Date('2026-12-20T10:00:00Z') })
      },
      count: (a: { where: Record<string, unknown> }) => { h.countWhere = a.where; return Promise.resolve(2) },
    },
    contact: { findFirst: () => Promise.resolve({ phone: '+919847012345', name: 'Anu', email: null }) },
    leadFakeFlag: {
      findFirst: (a: { where: Record<string, unknown> }) => {
        expect(a.where).toMatchObject({ account_id: 'acc' })
        return Promise.resolve(h.row)
      },
      findMany: (a: { where: Record<string, unknown> }) => { h.flagFindMany = a.where; return Promise.resolve([{ lead_id: 'l2' }]) },
      create: (a: { data: Record<string, unknown> }) => {
        h.creates.push(a.data)
        return h.createError ? Promise.reject(h.createError) : Promise.resolve(a.data)
      },
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        h.updates.push(a)
        return Promise.resolve({ count: h.updateCount })
      },
    },
  },
}))

import { clearFakeFlag, fakeReasons, flaggedAmong, loadFakeInput, REASON, recordFakeCheck } from './fake-lead'

const base = { phone: '+91 98470 12345', name: 'Anu Joseph', email: 'anu@gmail.com', leadsToday: 1 }

describe('fakeReasons', () => {
  it('a real-looking lead has no reasons', () => {
    expect(fakeReasons(base)).toEqual([])
    expect(fakeReasons({ ...base, phone: '+1 415 555 2671', name: 'Test Kitchen Owner', email: null })).toEqual([])
  })

  it('made-up numbers: one digit, a run, a repeated pair, too short or too long', () => {
    for (const phone of ['9999999999', '+91 12345678', '9876543210', '1212121212', '12345', '1234567890123456']) {
      expect(fakeReasons({ ...base, phone })).toContain(REASON.number)
    }
  })

  it('a number starting with 0 is not fake just for that', () => {
    expect(fakeReasons({ ...base, phone: '04842345671' })).not.toContain(REASON.number)
  })

  it('non-number ids (Instagram, website) are not checked as numbers', () => {
    expect(fakeReasons({ ...base, phone: 'ig:1784140000' })).toEqual([])
  })

  it('test names', () => {
    for (const name of ['test', 'Test 2', 'asdf', 'aaaa', 'FAKE', 'n/a']) {
      expect(fakeReasons({ ...base, name })).toContain(REASON.name)
    }
    for (const name of ['Hi', 'Hello', 'Testa Rossa', 'Abraham']) {
      expect(fakeReasons({ ...base, name })).not.toContain(REASON.name)
    }
  })

  it('throwaway, test and broken emails; also from an email: id', () => {
    for (const email of ['x@mailinator.com', 'test123@gmail.com', 'anu@example.com', 'not-an-email', 'a@b']) {
      expect(fakeReasons({ ...base, email })).toContain(REASON.email)
    }
    expect(fakeReasons({ ...base, email: null, phone: 'email:someone@yopmail.com' })).toContain(REASON.email)
    expect(fakeReasons({ ...base, email: 'Anu.J@Company.co.in' })).not.toContain(REASON.email)
  })

  it('many leads in a day', () => {
    expect(fakeReasons({ ...base, leadsToday: 2 })).toEqual([])
    expect(fakeReasons({ ...base, leadsToday: 3 })).toEqual([REASON.repeats(3)])
  })

  it('email: only the first of several addresses; letters of any language in the domain; abc@ is a real address', () => {
    expect(fakeReasons({ ...base, email: 'anu@gmail.com, office@firm.in' })).toEqual([])
    expect(fakeReasons({ ...base, email: 'anu@bücher.de' })).toEqual([])
    expect(fakeReasons({ ...base, email: 'abc@company.com' })).toEqual([])
  })
})

describe('recordFakeCheck', () => {
  const now = new Date('2026-12-27T10:00:00Z')
  beforeEach(() => {
    h.row = null; h.creates = []; h.updates = []; h.createError = null; h.updateCount = 1
  })

  it('a lead a person cleared is never flagged again', async () => {
    h.row = { cleared_at: new Date(), flagged_at: null, reasons: [] }
    expect(await recordFakeCheck('acc', 'l1', [REASON.name], now)).toBe(false)
    expect(h.creates).toEqual([])
    expect(h.updates).toEqual([])
  })

  it('new flag is created with the account', async () => {
    expect(await recordFakeCheck('acc', 'l1', [REASON.name], now)).toBe(true)
    expect(h.creates[0]).toMatchObject({ lead_id: 'l1', account_id: 'acc', reasons: [REASON.name], flagged_at: now })
  })

  it('two rounds at once: the duplicate is fine', async () => {
    h.createError = { code: 'P2002' }
    expect(await recordFakeCheck('acc', 'l1', [REASON.name], now)).toBe(true)
  })

  it('details now look real: the flag is taken off (only if not cleared)', async () => {
    h.row = { cleared_at: null, flagged_at: new Date(), reasons: [REASON.name] }
    expect(await recordFakeCheck('acc', 'l1', [], now)).toBe(false)
    expect(h.updates[0].where).toMatchObject({ lead_id: 'l1', account_id: 'acc', cleared_at: null })
    expect(h.updates[0].data).toMatchObject({ reasons: [], flagged_at: null })
  })

  it('same reasons: nothing written', async () => {
    h.row = { cleared_at: null, flagged_at: new Date(), reasons: [REASON.name] }
    expect(await recordFakeCheck('acc', 'l1', [REASON.name], now)).toBe(true)
    expect(h.updates).toEqual([])
  })

  it('a database failure counts as not flagged', async () => {
    h.createError = { code: 'P1001' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await recordFakeCheck('acc', 'l1', [REASON.name], now)).toBe(false)
    spy.mockRestore()
  })
})

describe('clearFakeFlag', () => {
  it('conditional on not yet cleared, scoped to the account', async () => {
    h.updates = []; h.updateCount = 1
    expect(await clearFakeFlag('acc', 'l1', 'u1', new Date())).toBe(true)
    expect(h.updates[0].where).toEqual({ lead_id: 'l1', account_id: 'acc', cleared_at: null })
    expect(h.updates[0].data).toMatchObject({ cleared_by: 'u1', flagged_at: null, reasons: [] })
    h.updateCount = 0
    expect(await clearFakeFlag('acc', 'l1', 'u1', new Date())).toBe(false)
  })
})

describe('loadFakeInput', () => {
  it('counts only the same person on the number, in the day up to this lead, not hidden or AI-suggested', async () => {
    const r = await loadFakeInput('acc', 'l1')
    expect(r).toEqual({ phone: '+919847012345', name: 'Anu', email: null, leadsToday: 2 })
    expect(h.countWhere).toEqual({
      account_id: 'acc', contact_id: 'c1', person_id: 'p2', is_hidden: false, ai_suggested: false,
      created_at: { gte: new Date('2026-12-19T10:00:00Z'), lt: new Date('2026-12-20T10:00:00.001Z') },
    })
  })
})

describe('flaggedAmong', () => {
  it('reads standing flags in the account only; nothing to ask, no read', async () => {
    h.flagFindMany = null
    expect(await flaggedAmong('acc', [])).toEqual(new Set())
    expect(h.flagFindMany).toBeNull()
    expect(await flaggedAmong('acc', ['l1', 'l2', 'l2'])).toEqual(new Set(['l2']))
    expect(h.flagFindMany).toEqual({ account_id: 'acc', lead_id: { in: ['l1', 'l2'] }, flagged_at: { not: null } })
  })
})

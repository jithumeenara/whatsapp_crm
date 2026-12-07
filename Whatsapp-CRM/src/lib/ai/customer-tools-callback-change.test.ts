import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Feature (asked for by the Lead AI work, 2026-12-07): a customer who booked
 * a call back says "cancel it" or "make it 4 pm instead". The assistant
 * could only add a second call back, so staff rang at the old time. The
 * tools must change only this contact's own pending call back, in this
 * account, atomically, and say plainly when there is none.
 */

const pending = { id: 'f1', lead_id: 'l1', assigned_to: 'a1', due_at: new Date(Date.now() + 86_400_000), title: 'Call back — Tue 8 Dec, 10:00' }
const db = {
  found: pending as typeof pending | null,
  /** When set, every pending call back the lookup returns (several = ambiguous). */
  list: null as null | Array<typeof pending>,
  findWhere: null as Record<string, unknown> | null,
  updateWhere: null as Record<string, unknown> | null,
  updateData: null as Record<string, unknown> | null,
  updateCount: 1,
  activities: [] as Array<Record<string, unknown>>,
}

function model(overrides: Record<string, unknown>) {
  return new Proxy(overrides, { get: (t, k: string) => (k in t ? t[k] : async () => null) })
}

vi.mock('@/lib/db', () => ({
  prisma: new Proxy({
    companyProfile: model({ findUnique: async () => ({ timezone: 'Asia/Kolkata' }) }),
    followUp: model({
      findMany: async ({ where }: { where: Record<string, unknown> }) => { db.findWhere = where; return db.list ?? (db.found ? [db.found] : []) },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        db.updateWhere = where
        db.updateData = data
        return { count: db.updateCount }
      },
    }),
    leadActivity: model({ create: async ({ data }: { data: Record<string, unknown> }) => { db.activities.push(data); return {} } }),
  } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : model({})) }),
}))
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))

const { runCustomerTool, customerToolDeclarations } = await import('./customer-tools')

const ctx = { accountId: 'acc', contactId: 'ct1', conversationId: 'c1', userId: 'u1' }
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

beforeEach(() => {
  db.found = pending
  db.list = null
  db.findWhere = null
  db.updateWhere = null
  db.updateData = null
  db.updateCount = 1
  db.activities = []
})

describe('cancel_callback', () => {
  it("cancels this contact's own pending call back, in this account, atomically", async () => {
    const out = (await runCustomerTool('cancel_callback', {}, ctx)) as Record<string, unknown>
    expect(out.cancelled).toBe(true)
    expect(db.findWhere).toMatchObject({ account_id: 'acc', contact_id: 'ct1', status: 'pending' })
    expect(db.updateWhere).toMatchObject({ id: 'f1', account_id: 'acc', status: 'pending' })
    expect(db.updateData).toMatchObject({ status: 'skipped' })
    expect(db.activities).toHaveLength(1)
    expect(db.activities[0]).toMatchObject({ lead_id: 'l1', account_id: 'acc' })
  })

  it('says plainly when there is no call back to cancel', async () => {
    db.found = null
    const out = (await runCustomerTool('cancel_callback', {}, ctx)) as Record<string, unknown>
    expect(out.cancelled).toBe(false)
    expect(String(out.note)).toMatch(/no call back/i)
    expect(db.updateWhere).toBeNull()
  })

  it('a call back someone else changed meanwhile is not claimed as cancelled', async () => {
    db.updateCount = 0
    const out = (await runCustomerTool('cancel_callback', {}, ctx)) as Record<string, unknown>
    expect(out.cancelled).toBe(false)
    expect(db.activities).toHaveLength(0)
  })
})

describe('which call back (security review, 2026-12-07)', () => {
  const second = { ...pending, id: 'f2', title: 'Call back — Fri 11 Dec, 16:00' }

  it("only the customer's own call backs, not long overdue ones nor staff reminders", async () => {
    await runCustomerTool('cancel_callback', {}, ctx)
    const w = JSON.stringify(db.findWhere)
    expect(w).toContain('due_at')
    expect(w).toContain('The customer asked')
    expect(w).toContain('the customer chose this time')
  })

  it('two booked: changes nothing and asks which', async () => {
    db.list = [pending, second]
    const out = (await runCustomerTool('cancel_callback', {}, ctx)) as Record<string, unknown>
    expect(out.cancelled).toBe(false)
    expect(String(out.note)).toContain('Tue 8 Dec, 10:00')
    expect(String(out.note)).toContain('Fri 11 Dec, 16:00')
    expect(db.updateWhere).toBeNull()
  })

  it('two booked and the customer named one: changes that one', async () => {
    db.list = [pending, second]
    const out = (await runCustomerTool('reschedule_callback', { which: 'Fri 11 Dec, 16:00', date: inDays(3), time: '11:00' }, ctx)) as Record<string, unknown>
    expect(out.moved).toBe(true)
    expect(db.updateWhere).toMatchObject({ id: 'f2' })
  })
})

describe('reschedule_callback', () => {
  it('moves the pending call back to the new time', async () => {
    const out = (await runCustomerTool('reschedule_callback', { date: inDays(2), time: '16:00' }, ctx)) as Record<string, unknown>
    expect(out.moved).toBe(true)
    expect(db.updateWhere).toMatchObject({ id: 'f1', account_id: 'acc', status: 'pending' })
    expect(db.updateData?.due_at).toBeInstanceOf(Date)
    expect(String(db.updateData?.title)).toMatch(/^Call back — /)
    expect(db.activities).toHaveLength(1)
  })

  it('refuses a time already gone, and changes nothing', async () => {
    const out = (await runCustomerTool('reschedule_callback', { date: inDays(-2), time: '10:00' }, ctx)) as Record<string, unknown>
    expect(out.moved).toBe(false)
    expect(db.updateWhere).toBeNull()
  })

  it('with no call back booked, says so instead of inventing one', async () => {
    db.found = null
    const out = (await runCustomerTool('reschedule_callback', { date: inDays(2), time: '16:00' }, ctx)) as Record<string, unknown>
    expect(out.moved).toBe(false)
    expect(String(out.note)).toMatch(/no call back/i)
  })
})

describe('who is offered them', () => {
  it('a draft (no side effects) is not offered either tool', () => {
    const names = customerToolDeclarations({ ...ctx, noSideEffects: true }).map((d) => d.name)
    expect(names).not.toContain('cancel_callback')
    expect(names).not.toContain('reschedule_callback')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Security review of Lead AI step 3B: my_appointments returned the title of
 * every pending follow-up. A follow-up the Lead AI made from the customer's own
 * words ("Customer said they would ...", source 'customer_words') is staff
 * tracking, not a booking, and its title is AI text built from what the
 * customer typed - read back to the customer assistant as a tool result it
 * would be a second-order prompt-injection path. Those rows stay out; a normal
 * follow-up (a call back, an appointment) is still listed.
 */

const db = {
  rows: [] as Array<{ id: string; title: string; due_at: Date; note: string | null }>,
  sourced: [] as string[],
  columnMissing: false,
  transient: false,
  missingCodeOnly: false,
  findArgs: [] as Array<Record<string, unknown>>,
}

function model(overrides: Record<string, unknown>) {
  return new Proxy(overrides, { get: (t, k: string) => (k in t ? t[k] : async () => null) })
}

vi.mock('@/lib/db', () => ({
  prisma: new Proxy({
    $queryRaw: async (q: { strings: readonly string[] }) => {
      const text = q.strings.join('?')
      if (/source IS NOT NULL/.test(text)) {
        if (db.columnMissing) throw new Error('column "source" does not exist')
        if (db.missingCodeOnly) throw Object.assign(new Error('Raw query failed. Code: 42703. Message: kolumne existiert nicht'), { code: 'P2010', meta: { code: '42703' } })
        if (db.transient) throw new Error('Timed out fetching a new connection from the connection pool')
        return db.sourced.map((id) => ({ id }))
      }
      return []
    },
    companyProfile: model({ findUnique: async () => ({ timezone: 'Asia/Kolkata' }) }),
    followUp: model({
      findMany: async (a: { where: { id?: { notIn?: string[] } } }) => {
        db.findArgs.push(a as Record<string, unknown>)
        const out = a.where.id?.notIn ?? []
        return db.rows.filter((r) => !out.includes(r.id))
      },
    }),
  } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : model({})) }),
}))
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))

const { runCustomerTool } = await import('./customer-tools')

const ctx = { accountId: 'acc', contactId: 'ct1', conversationId: 'c1', userId: 'u1' }

beforeEach(() => {
  db.rows = [
    { id: 'f-call', title: 'Call back - JITHU', due_at: new Date('2026-12-23T04:30:00Z'), note: null },
    { id: 'f-promise', title: 'Customer said they would pay the course fee', due_at: new Date('2026-12-25T04:30:00Z'), note: 'From the customer...' },
  ]
  db.sourced = ['f-promise']
  db.columnMissing = false
  db.transient = false
  db.missingCodeOnly = false
  db.findArgs = []
})

describe('my_appointments', () => {
  it("leaves out the Lead AI's own tracking follow-ups and keeps a normal one", async () => {
    const out = (await runCustomerTool('my_appointments', {}, ctx)) as { found: boolean; scheduled: Array<{ what: string }> }
    expect(out.found).toBe(true)
    const whats = out.scheduled.map((s) => s.what)
    expect(whats).toContain('Call back - JITHU')
    expect(whats).not.toContain('Customer said they would pay the course fee')
  })

  it('a server without migration 243 (no source column) still lists everything', async () => {
    db.columnMissing = true
    db.rows = [db.rows[0]]
    const out = (await runCustomerTool('my_appointments', {}, ctx)) as { found: boolean; scheduled: Array<{ what: string }> }
    expect(out.scheduled.map((s) => s.what)).toEqual(['Call back - JITHU'])
  })

  it('the tracking check failing for another reason (pool timeout): no titles are read back, the assistant is told to have the team confirm', async () => {
    db.transient = true
    const out = (await runCustomerTool('my_appointments', {}, ctx)) as Record<string, unknown>
    expect(JSON.stringify(out)).not.toContain('Customer said')
    expect(out.found).toBe(false)
    expect(String(out.note)).toMatch(/could not be checked/i)
  })

  it('a missing column reported in another language (error code 42703) still lists everything', async () => {
    db.missingCodeOnly = true
    db.rows = [db.rows[0]]
    const out = (await runCustomerTool('my_appointments', {}, ctx)) as { found: boolean; scheduled: Array<{ what: string }> }
    expect(out.found).toBe(true)
  })

  it('only this customer, this account', async () => {
    await runCustomerTool('my_appointments', {}, ctx)
    expect(db.findArgs[0]).toMatchObject({ where: { account_id: 'acc', contact_id: 'ct1', status: 'pending' } })
  })
})

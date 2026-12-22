import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Lead AI step 3, part B: the sweep reads customers' recent messages that name
 * a time, asks one small AI call whether it is a promise with a day, and makes
 * a follow-up for the lead's owner (Assist / Autopilot) or only logs what it
 * would do (Suggest). Every message is looked at once.
 */

const h = vi.hoisted(() => ({
  sql: [] as Array<{ text: string; values: unknown[] }>,
  candidates: [] as Array<Record<string, unknown>>,
  overlap: [] as Array<{ id: string }>,
  inserted: [] as Array<{ values: unknown[] }>,
  claims: [] as Array<Record<string, unknown>>,
  claimTaken: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings: readonly string[]; values: unknown[] }) => {
      const text = q.strings.join('?')
      h.sql.push({ text, values: q.values })
      if (/INSERT INTO follow_ups/.test(text)) {
        h.inserted.push({ values: q.values })
        return [{ id: 'new-f' }]
      }
      if (/FROM follow_ups/.test(text)) return h.overlap
      if (/FROM messages m/.test(text)) return h.candidates
      return []
    },
    message: {
      findMany: async () => [
        { sender_type: 'agent', content_text: 'The fee is 5000. When can you pay?', created_at: new Date('2026-12-22T05:00:00Z') },
        { sender_type: 'customer', content_text: 'I will pay on Friday', created_at: new Date('2026-12-22T05:30:00Z') },
      ],
    },
  },
}))
vi.mock('@/lib/lead-agent/store', () => ({
  claimAction: async (a: Record<string, unknown>) => {
    h.claims.push(a)
    return h.claimTaken ? null : 'claim-1'
  },
  finishAction: async () => {},
}))

import { SCAN_PER_PASS, scanCustomerPromises } from './promise-words-store'

const ACC = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const CREATOR = '33333333-3333-4333-8333-333333333333'
const now = new Date('2026-12-22T06:00:00Z') // Tue 11:30 in Kochi

const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', conversation_id: 'cv1', content_text: 'I will pay on Friday', transcript: null,
  created_at: new Date('2026-12-22T05:30:00Z'), contact_id: 'c1', lead_id: 'L1', assigned_to: OWNER, lead_user_id: CREATOR, ...over,
})
const friday = { kind: 'pay' as const, what: 'pay the course fee', date: '2026-12-25', time: null }

function deps(value: unknown = friday, ok = true, reason = 'failed') {
  const calls: unknown[] = []
  return {
    calls,
    read: async (a: unknown) => {
      calls.push(a)
      return ok ? { ok: true as const, value: value as typeof friday | null } : { ok: false as const, reason: reason as 'budget' }
    },
  }
}

const run = (mode: 'off' | 'suggest' | 'assist' | 'autopilot', d = deps()) =>
  scanCustomerPromises({ accountId: ACC, mode, now, tz: 'Asia/Kolkata' }, d)

beforeEach(() => {
  h.sql = []
  h.candidates = [msg()]
  h.overlap = []
  h.inserted = []
  h.claims = []
  h.claimTaken = false
})

describe('customer promises become follow-ups', () => {
  it('Off: nothing is read', async () => {
    const d = deps()
    expect(await run('off', d)).toEqual({ checked: 0, made: 0, suggested: 0 })
    expect(h.sql).toHaveLength(0)
    expect(d.calls).toHaveLength(0)
  })

  it('looks only at this account, open leads, customer messages, and messages not looked at before', async () => {
    await run('assist')
    const q = h.sql.find((s) => /FROM messages m/.test(s.text))!
    expect(q.values).toContain(ACC)
    expect(q.text).toMatch(/sender_type = 'customer'/)
    expect(q.text).toMatch(/status <> 'closed'/)
    expect(q.text).toMatch(/lost_at IS NULL/)
    expect(q.text).toMatch(/converted_at IS NULL/)
    expect(q.text).toMatch(/is_hidden = false/)
    expect(q.text).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM lead_agent_actions/)
  })

  it('a message without a time word costs no AI call', async () => {
    h.candidates = [msg({ content_text: 'ok thanks' })]
    const d = deps()
    await run('assist', d)
    expect(d.calls).toHaveLength(0)
    expect(h.inserted).toHaveLength(0)
  })

  it('Assist: makes one follow-up for the lead owner, due that day at 10 in the business zone, marked as the customer\'s words', async () => {
    const r = await run('assist')
    expect(r).toEqual({ checked: 1, made: 1, suggested: 0 })
    expect(h.inserted).toHaveLength(1)
    const v = h.inserted[0].values
    expect(v).toContain(ACC)
    expect(v).toContain(OWNER) // user_id and assigned_to
    expect(v).toContain('L1')
    expect(v).toContain('c1')
    expect(v).toContain('m1') // source_message_id
    expect(v).toContain('2026-12-25T04:30:00.000Z')
    expect(v).toContain('Customer said they would pay the course fee')
    expect(v.some((x) => typeof x === 'string' && x.includes('I will pay on Friday'))).toBe(true)
    const ins = h.sql.find((s) => /INSERT INTO follow_ups/.test(s.text))!
    expect(ins.text).toMatch(/'customer_words'/)
    expect(ins.text).toMatch(/ON CONFLICT/)
    expect(h.claims[0]).toMatchObject({ accountId: ACC, leadId: 'L1', action: 'promise_scan', dayKey: 'm1', status: 'done' })
  })

  it('no owner on the lead: its creator gets it', async () => {
    h.candidates = [msg({ assigned_to: null })]
    await run('assist')
    expect(h.inserted[0].values).toContain(CREATOR)
  })

  it('Suggest: logs what it would do, makes nothing', async () => {
    const r = await run('suggest')
    expect(r).toEqual({ checked: 1, made: 0, suggested: 1 })
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'suggested', action: 'promise_scan', dayKey: 'm1' })
    expect(String(h.claims[0].reason)).toContain('pay the course fee')
  })

  it('no promise in it: recorded as looked at, nothing made', async () => {
    const r = await run('assist', deps(null))
    expect(r.made).toBe(0)
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'skipped', dayKey: 'm1' })
  })

  it('a follow-up already set near that time (e.g. a booked call back): nothing more', async () => {
    h.overlap = [{ id: 'existing' }]
    await run('assist')
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'skipped' })
  })

  it('a day that has passed: nothing made', async () => {
    await run('assist', deps({ ...friday, date: '2026-12-20', time: '10:00' }))
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'skipped' })
  })

  it('AI budget used up: stops, and records nothing, so it is tried again later', async () => {
    h.candidates = [msg(), msg({ id: 'm2' })]
    const d = deps(friday, false, 'budget')
    await run('assist', d)
    expect(d.calls).toHaveLength(1)
    expect(h.claims).toHaveLength(0)
  })

  it('another server already took the message: no follow-up', async () => {
    h.claimTaken = true
    await run('assist')
    expect(h.inserted).toHaveLength(0)
  })

  it(`at most ${'SCAN_PER_PASS'} AI calls a pass`, async () => {
    h.candidates = Array.from({ length: 20 }, (_, i) => msg({ id: `m${i}` }))
    const d = deps(null)
    await run('assist', d)
    expect(d.calls).toHaveLength(SCAN_PER_PASS)
  })
})

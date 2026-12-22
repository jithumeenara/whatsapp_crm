import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Lead AI step 3, part B: the sweep reads customers' recent messages that name
 * a time, asks one small AI call whether it is a promise with a day, and makes
 * a follow-up for the lead's owner (Assist / Autopilot) or only logs what it
 * would do (Suggest). Every message is looked at once per mode.
 */

const h = vi.hoisted(() => ({
  sql: [] as Array<{ text: string; values: unknown[] }>,
  candidates: [] as Array<Record<string, unknown>>,
  overlap: [] as Array<{ id: string }>,
  pending: 0,
  hasColumns: true,
  inserted: [] as Array<{ values: unknown[] }>,
  insertReturns: [{ id: 'new-f' }] as Array<{ id: string }>,
  insertThrows: false,
  countThrows: false,
  claims: [] as Array<Record<string, unknown>>,
  claimTaken: false,
  activeMembers: [] as string[],
  owners: [] as string[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings: readonly string[]; values: unknown[] }) => {
      const text = q.strings.join('?')
      h.sql.push({ text, values: q.values })
      if (/information_schema\.columns/.test(text)) return h.hasColumns ? [{ ok: 1 }] : []
      if (/INSERT INTO follow_ups/.test(text)) {
        if (h.insertThrows) throw new Error('connection reset')
        h.inserted.push({ values: q.values })
        return h.insertReturns
      }
      if (/count\(\*\)/i.test(text)) {
        if (h.countThrows) throw new Error('connection reset')
        return [{ n: h.pending }]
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
    profile: {
      findFirst: async (a: { where: { user_id?: string; account_role?: string } }) => {
        if (a.where.account_role === 'owner') return h.owners.length ? { user_id: h.owners[0] } : null
        return a.where.user_id && h.activeMembers.includes(a.where.user_id) ? { user_id: a.where.user_id } : null
      },
    },
  },
}))
vi.mock('@/lib/lead-agent/store', () => ({
  claimAction: async (a: Record<string, unknown>) => {
    h.claims.push(a)
    return h.claimTaken ? null : 'claim-1'
  },
}))

import { SCAN_PER_PASS, scanCustomerPromises } from './promise-words-store'

const ACC = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const CREATOR = '33333333-3333-4333-8333-333333333333'
const BOSS = '44444444-4444-4444-8444-444444444444'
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
  h.pending = 0
  h.hasColumns = true
  h.inserted = []
  h.insertReturns = [{ id: 'new-f' }]
  h.insertThrows = false
  h.countThrows = false
  h.claims = []
  h.claimTaken = false
  h.activeMembers = [OWNER, CREATOR]
  h.owners = [BOSS]
})

describe('customer promises become follow-ups', () => {
  it('Off: nothing is read', async () => {
    const d = deps()
    expect(await run('off', d)).toEqual({ checked: 0, made: 0, suggested: 0 })
    expect(h.sql).toHaveLength(0)
    expect(d.calls).toHaveLength(0)
  })

  it('a server without migration 243: nothing is read and no AI is spent', async () => {
    h.hasColumns = false
    const d = deps()
    await run('assist', d)
    expect(d.calls).toHaveLength(0)
    expect(h.sql.some((s) => /FROM messages m/.test(s.text))).toBe(false)
  })

  it('looks only at this account, open leads, customer messages that may name a time, not looked at before', async () => {
    await run('assist')
    const q = h.sql.find((s) => /FROM messages m/.test(s.text))!
    expect(q.values).toContain(ACC)
    expect(q.text).toMatch(/sender_type = 'customer'/)
    expect(q.text).toMatch(/status <> 'closed'/)
    expect(q.text).toMatch(/lost_at IS NULL/)
    expect(q.text).toMatch(/converted_at IS NULL/)
    expect(q.text).toMatch(/is_hidden = false/)
    expect(q.text).toMatch(/~\*/)
    expect(q.text).toMatch(/NULLIF\(btrim\(m\.content_text\), ''\)/)
    expect(q.text).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM lead_agent_actions/)
    expect(q.values).toContain(':promise_scan:')
  })

  it('a message without a time word costs no AI call', async () => {
    h.candidates = [msg({ content_text: 'ok thanks' })]
    const d = deps()
    await run('assist', d)
    expect(d.calls).toHaveLength(0)
    expect(h.inserted).toHaveLength(0)
  })

  it("Assist: makes one follow-up for the lead owner, due that day at 10 in the business zone, marked as the customer's words", async () => {
    const r = await run('assist')
    expect(r).toEqual({ checked: 1, made: 1, suggested: 0 })
    expect(h.inserted).toHaveLength(1)
    const v = h.inserted[0].values
    expect(v).toContain(ACC)
    expect(v).toContain(OWNER)
    expect(v).toContain('L1')
    expect(v).toContain('c1')
    expect(v).toContain('m1')
    expect(v).toContain('2026-12-25T04:30:00.000Z')
    expect(v).toContain('Customer said they would pay the course fee')
    expect(v.some((x) => typeof x === 'string' && x.includes('I will pay on Friday'))).toBe(true)
    const ins = h.sql.find((s) => /INSERT INTO follow_ups/.test(s.text))!
    expect(ins.text).toMatch(/'customer_words'/)
    expect(ins.text).toMatch(/ON CONFLICT/)
    expect(h.claims[0]).toMatchObject({ accountId: ACC, leadId: 'L1', action: 'promise_scan', dayKey: 'm1', status: 'done' })
  })

  it('the follow-up is made before the log says so: a failed insert logs nothing, so the message is tried again', async () => {
    h.insertThrows = true
    const r = await run('assist')
    expect(r.made).toBe(0)
    expect(h.claims).toHaveLength(0)
  })

  it('already made (another server): logged as skipped, not counted', async () => {
    h.insertReturns = []
    const r = await run('assist')
    expect(r.made).toBe(0)
    expect(h.claims[0]).toMatchObject({ status: 'skipped' })
  })

  it('no owner on the lead: its creator gets it', async () => {
    h.candidates = [msg({ assigned_to: null })]
    await run('assist')
    expect(h.inserted[0].values).toContain(CREATOR)
  })

  it('an owner who was switched off: the creator, else a workspace owner', async () => {
    h.activeMembers = [CREATOR]
    await run('assist')
    expect(h.inserted[0].values).toContain(CREATOR)
    expect(h.inserted[0].values).not.toContain(OWNER)
    h.inserted = []
    h.claims = []
    h.activeMembers = []
    await run('assist')
    expect(h.inserted[0].values).toContain(BOSS)
  })

  it('Suggest: logs what it would do under its own key (switching to Assist later still makes it), makes nothing', async () => {
    const r = await run('suggest')
    expect(r).toEqual({ checked: 1, made: 0, suggested: 1 })
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'suggested', action: 'promise_scan_suggest', dayKey: 'm1' })
    expect(String(h.claims[0].reason)).toContain('pay the course fee')
    const q = h.sql.find((s) => /FROM messages m/.test(s.text))!
    expect(q.values).toContain(':promise_scan_suggest:')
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

  it('a day before the message was written (the AI got the weekday wrong): nothing made', async () => {
    h.candidates = [msg({ created_at: new Date('2026-12-24T05:30:00Z') })]
    await run('assist', deps({ ...friday, date: '2026-12-23', time: '18:00' }))
    expect(h.inserted).toHaveLength(0)
  })

  it('AI budget used up: stops, and records nothing, so it is tried again later', async () => {
    h.candidates = [msg(), msg({ id: 'm2', conversation_id: 'cv2' })]
    const d = deps(friday, false, 'budget')
    await run('assist', d)
    expect(d.calls).toHaveLength(1)
    expect(h.claims).toHaveLength(0)
  })

  it('AI failed (outage): stops, records nothing', async () => {
    h.candidates = [msg(), msg({ id: 'm2', conversation_id: 'cv2' })]
    const d = deps(friday, false, 'failed')
    await run('assist', d)
    expect(d.calls).toHaveLength(1)
    expect(h.claims).toHaveLength(0)
  })

  it('an answer the AI keeps getting wrong does not block the messages after it, and is given up on after two tries', async () => {
    h.candidates = [msg({ id: 'mBad' }), msg({ id: 'mGood', conversation_id: 'cv2', contact_id: 'c2' })]
    const d = deps(friday, false, 'unreadable')
    await run('assist', d)
    expect(d.calls).toHaveLength(2)
    expect(h.claims).toHaveLength(0)
    await run('assist', d)
    expect(h.claims.map((c) => c.dayKey).sort()).toEqual(['mBad', 'mGood'])
    expect(h.claims.every((c) => c.status === 'skipped')).toBe(true)
  })

  it('a message that throws every pass is given up on after two tries', async () => {
    h.candidates = [msg({ id: 'mThrow' })]
    h.insertThrows = true
    await run('assist')
    await run('assist')
    expect(h.claims).toEqual([expect.objectContaining({ dayKey: 'mThrow', status: 'skipped' })])
  })

  it('a database outage before the AI answered does not use up tries: nothing is given up on', async () => {
    h.countThrows = true
    await run('assist')
    await run('assist')
    await run('assist')
    expect(h.claims).toHaveLength(0)
  })

  it('the open-promise count is read once per customer per pass', async () => {
    h.candidates = [msg({ content_text: 'ok' }), msg({ id: 'm2', content_text: 'fine' }), msg({ id: 'm3', conversation_id: 'cv9' })]
    await run('assist', deps(null))
    expect(h.sql.filter((q) => /count\(\*\)/i.test(q.text))).toHaveLength(1)
  })

  it('a message with no words for the AI: recorded as skipped', async () => {
    await run('assist', deps(friday, false, 'empty'))
    expect(h.claims[0]).toMatchObject({ status: 'skipped' })
  })

  it('one message per chat per pass, so one busy customer cannot take every check', async () => {
    h.candidates = [msg(), msg({ id: 'm2' }), msg({ id: 'm3' }), msg({ id: 'm4', conversation_id: 'cv2', contact_id: 'c2' })]
    const d = deps(null)
    await run('assist', d)
    expect(d.calls).toHaveLength(2)
  })

  it('a customer with 3 open promise follow-ups already gets no more (and costs no AI)', async () => {
    h.pending = 3
    const d = deps()
    await run('assist', d)
    expect(d.calls).toHaveLength(0)
    expect(h.inserted).toHaveLength(0)
  })

  it(`at most SCAN_PER_PASS AI calls a pass`, async () => {
    h.candidates = Array.from({ length: 20 }, (_, i) => msg({ id: `m${i}`, conversation_id: `cv${i}`, contact_id: `c${i}` }))
    const d = deps(null)
    await run('assist', d)
    expect(d.calls).toHaveLength(SCAN_PER_PASS)
  })
})

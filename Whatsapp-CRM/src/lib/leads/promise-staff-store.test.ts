import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Lead AI step 3, part C: a team member's own promise to the customer
 * ("I'll call you back with the price on Friday", "നാളെ വിളിക്കാം") becomes
 * a follow-up for THAT team member, so it is not forgotten. Only messages a
 * person typed and that reached the customer count - not the AI's, not a
 * template, not a failed send. Assist / Autopilot make it; Suggest only logs.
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

import { scanStaffPromises } from './promise-words-store'

const ACC = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const CREATOR = '33333333-3333-4333-8333-333333333333'
const BOSS = '44444444-4444-4444-8444-444444444444'
const now = new Date('2026-12-22T06:00:00Z') // Tue 11:30 in Kochi

const SENDER = '55555555-5555-4555-8555-555555555555'
const msg = (over: Record<string, unknown> = {}) => ({
  id: 'm1', conversation_id: 'cv1', content_text: 'I will call you back with the price on Friday', transcript: null, sender_id: SENDER,
  created_at: new Date('2026-12-22T05:30:00Z'), contact_id: 'c1', lead_id: 'L1', assigned_to: OWNER, lead_user_id: CREATOR, ...over,
})
const friday = { kind: 'call' as const, what: 'call back with the price', date: '2026-12-25', time: null }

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
  scanStaffPromises({ accountId: ACC, mode, now, tz: 'Asia/Kolkata' }, d)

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
  h.activeMembers = [SENDER, OWNER, CREATOR]
  h.owners = [BOSS]
})

describe('team promises become follow-ups for the one who made them', () => {
  it('Off: nothing is read', async () => {
    const d = deps()
    expect(await run('off', d)).toEqual({ checked: 0, made: 0, suggested: 0 })
    expect(h.sql).toHaveLength(0)
  })

  it('looks only at what a team member typed and the customer got, on open leads, not looked at before', async () => {
    await run('assist')
    const q = h.sql.find((s) => /FROM messages m/.test(s.text))!
    expect(q.values).toContain(ACC)
    expect(q.text).toMatch(/sender_type = 'agent'/)
    expect(q.text).toMatch(/sender_id IS NOT NULL/)
    expect(q.text).toMatch(/bot_source IS NULL/)
    expect(q.text).toMatch(/content_type = 'text'/)
    expect(q.text).toMatch(/status <> 'failed'/)
    expect(q.text).toMatch(/status <> 'closed'/)
    expect(q.text).not.toMatch(/sender_type = 'customer'/)
    expect(q.values).toContain(':staff_promise_scan:')
  })

  it('Assist: one follow-up for the team member who wrote it, marked as the team\'s words', async () => {
    const r = await run('assist')
    expect(r).toEqual({ checked: 1, made: 1, suggested: 0 })
    const v = h.inserted[0].values
    expect(v).toContain(SENDER)
    expect(v).not.toContain(OWNER)
    expect(v).toContain('You told the customer you would call back with the price')
    expect(v).toContain('2026-12-25T04:30:00.000Z')
    const ins = h.sql.find((s) => /INSERT INTO follow_ups/.test(s.text))!
    expect(ins.text).toMatch(/'staff_words'/)
    expect(h.claims[0]).toMatchObject({ action: 'staff_promise_scan', dayKey: 'm1', status: 'done' })
  })

  it('the writer was switched off: the lead owner gets it', async () => {
    h.activeMembers = [OWNER, CREATOR]
    await run('assist')
    expect(h.inserted[0].values).toContain(OWNER)
    // It was not the owner who said it.
    expect(h.inserted[0].values).toContain('The team told the customer they would call back with the price')
  })

  it('the open count is for the team\'s own promise follow-ups', async () => {
    await run('assist')
    const c = h.sql.find((s) => /count\(\*\)/i.test(s.text))!
    expect(c.text).toMatch(/source = 'staff_words'/)
  })

  it('Suggest: logs under its own key, makes nothing', async () => {
    const r = await run('suggest')
    expect(r).toEqual({ checked: 1, made: 0, suggested: 1 })
    expect(h.inserted).toHaveLength(0)
    expect(h.claims[0]).toMatchObject({ status: 'suggested', action: 'staff_promise_scan_suggest' })
  })

  it('no promise in it: recorded as looked at', async () => {
    await run('assist', deps(null))
    expect(h.claims[0]).toMatchObject({ status: 'skipped', action: 'staff_promise_scan' })
  })

  it('anything already set for that customer on the same day covers it (a call back the assistant booked for the evening, say)', async () => {
    h.overlap = [{ id: 'callback-6pm' }]
    await run('assist')
    expect(h.inserted).toHaveLength(0)
    const q = h.sql.find((x) => /FROM follow_ups/.test(x.text) && /BETWEEN/.test(x.text))!
    expect(q.values).toContain('2026-12-24T18:30:00.000Z')
    expect(q.values).toContain('2026-12-25T18:29:59.999Z')
  })
})

/**
 * API-key sends are tagged bot_source 'api' just after they are saved. The scan
 * waits two minutes before reading a new message, so a tag landing a moment
 * after the save is always in place before the message is read as staff words.
 */
describe('a message is read only once it has settled', () => {
  beforeEach(() => { h.sql = []; h.candidates = [] })
  it('the staff scan reads only messages at least two minutes old, and never a tagged one', async () => {
    await run('assist')
    const q = h.sql.find((s) => /FROM messages m/.test(s.text))
    expect(q?.text).toMatch(/m\.bot_source IS NULL/)
    expect(q?.text).toMatch(/m\.created_at <= \?::timestamptz/)
    expect(q?.values).toContain(new Date(now.getTime() - 2 * 60_000).toISOString())
  })
})

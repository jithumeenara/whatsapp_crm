import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Lead AI step 3, part A: a follow-up that has passed its time and is still
 * pending tells its owner once, and a supervisor (or the owners) once more a
 * day later. Old overdue follow-ups from before this existed never flood
 * anyone; Suggest mode and closed hours send nothing.
 */

const h = vi.hoisted(() => ({
  sql: [] as Array<{ text: string; values: unknown[] }>,
  remindRows: [] as Array<Record<string, unknown>>,
  escalateRows: [] as Array<Record<string, unknown>>,
  profiles: [] as Array<{ user_id: string; account_role: string }>,
  sent: [] as Array<Record<string, unknown>>,
  fail: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings: readonly string[]; values: unknown[] }) => {
      if (h.fail) throw new Error('column "reminded_at" does not exist')
      const text = q.strings.join('?')
      h.sql.push({ text, values: q.values })
      if (/SET reminded_at/.test(text)) return h.remindRows
      if (/SET escalated_at/.test(text)) return h.escalateRows
      return []
    },
    contact: { findMany: async () => [{ id: 'c1', name: 'Anu Joseph' }] },
    profile: {
      findMany: async (a: { where: { account_role: { in: string[] } } }) =>
        h.profiles.filter((p) => a.where.account_role.in.includes(p.account_role)),
    },
  },
}))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: async (input: Record<string, unknown>) => {
    h.sent.push(input)
    return { stored: true, telegram: 'sent' }
  },
}))

import { ESCALATE_AFTER_MS, ESCALATE_GAP_MS, REMIND_AFTER_MS, REMIND_WINDOW_MS, remindOverdueFollowUps } from './promise-reminders'

const ACC = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const CREATOR = '33333333-3333-4333-8333-333333333333'
const SUP = '44444444-4444-4444-8444-444444444444'
const OWNER = '55555555-5555-4555-8555-555555555555'
const LEAD = '66666666-6666-4666-8666-666666666666'
const now = new Date('2026-12-22T10:00:00Z')
const due = new Date('2026-12-22T09:00:00Z')

const row = (over: Record<string, unknown> = {}) => ({
  id: 'f1', title: 'Call back about fees', due_at: due, assigned_to: AGENT, user_id: CREATOR,
  lead_id: LEAD, contact_id: 'c1', source: null, source_quote: null, ...over,
})

const run = (over: Partial<Parameters<typeof remindOverdueFollowUps>[0]> = {}) =>
  remindOverdueFollowUps({ accountId: ACC, now, tz: 'Asia/Kolkata', teamOpen: true, canAlert: true, ...over })

beforeEach(() => {
  h.sql = []
  h.remindRows = []
  h.escalateRows = []
  h.profiles = [{ user_id: SUP, account_role: 'supervisor' }, { user_id: OWNER, account_role: 'owner' }]
  h.sent = []
  h.fail = false
})

describe('overdue follow-up reminders', () => {
  it('Suggest mode sends nothing and claims nothing', async () => {
    h.remindRows = [row()]
    const r = await run({ canAlert: false })
    expect(r).toEqual({ reminded: 0, escalated: 0 })
    expect(h.sql).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
  })

  it('outside working hours nothing is sent and nothing claimed (it goes out when the team is back)', async () => {
    h.remindRows = [row()]
    await run({ teamOpen: false })
    expect(h.sql).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
  })

  it('tells the person it was given to, once per due time, with a link to the lead', async () => {
    h.remindRows = [row()]
    const r = await run()
    expect(r.reminded).toBe(1)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({
      accountId: ACC,
      userId: AGENT,
      kind: 'reminder',
      link: `/leads/${LEAD}`,
      leadId: LEAD,
      dedupeKey: `followup_due:f1:${due.toISOString()}`,
    })
    expect(String(h.sent[0].title)).toContain('Call back about fees')
    expect(JSON.stringify(h.sent[0])).toContain('Anu Joseph')
  })

  it('with nobody assigned, the person who made it is told', async () => {
    h.remindRows = [row({ assigned_to: null })]
    await run()
    expect(h.sent[0].userId).toBe(CREATOR)
  })

  it('claims only recent overdue ones (no flood of old follow-ups), this account only, and a moved one again', async () => {
    await run()
    const remind = h.sql.find((s) => /SET reminded_at/.test(s.text))!
    expect(remind.text).toMatch(/account_id = \?::uuid/)
    expect(remind.text).toMatch(/status = 'pending'/)
    expect(remind.text).toMatch(/reminded_at IS NULL OR f?\.?reminded_at < f?\.?due_at/)
    expect(remind.values).toContain(ACC)
    expect(remind.values).toContain(new Date(now.getTime() - REMIND_AFTER_MS).toISOString())
    expect(remind.values).toContain(new Date(now.getTime() - REMIND_WINDOW_MS).toISOString())
  })

  it('a day later, still pending: supervisors are told, never the person who already was', async () => {
    h.escalateRows = [row({ due_at: new Date(now.getTime() - ESCALATE_AFTER_MS - 60_000) })]
    h.profiles.push({ user_id: AGENT, account_role: 'supervisor' })
    const r = await run()
    expect(r.escalated).toBe(1)
    const to = h.sent.map((s) => s.userId)
    expect(to).toContain(SUP)
    expect(to).not.toContain(AGENT)
    expect(to).not.toContain(OWNER)
    expect(String(h.sent[0].dedupeKey)).toMatch(/^followup_late:f1:/)
    const esc = h.sql.find((s) => /SET escalated_at/.test(s.text))!
    expect(esc.text).toMatch(/reminded_at IS NOT NULL/)
  })

  it('the owner gets hours after their reminder before a supervisor hears (no reminder and escalation in one pass)', async () => {
    await run()
    const esc = h.sql.find((s) => /SET escalated_at/.test(s.text))!
    expect(esc.text).toMatch(/reminded_at <= \?::timestamptz/)
    expect(esc.values).toContain(new Date(now.getTime() - ESCALATE_GAP_MS).toISOString())
  })

  it('with no supervisor, the owners and admins are told', async () => {
    h.escalateRows = [row()]
    h.profiles = [{ user_id: OWNER, account_role: 'owner' }]
    await run()
    expect(h.sent.map((s) => s.userId)).toEqual([OWNER])
  })

  it('a server without migration 243 does not throw', async () => {
    h.fail = true
    await expect(run()).resolves.toEqual({ reminded: 0, escalated: 0 })
  })
})

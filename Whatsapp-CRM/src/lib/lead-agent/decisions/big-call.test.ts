import { beforeEach, describe, expect, it, vi } from 'vitest'

// 1b extra (4): a big lead writing right now that nobody called today — "call now?".
const h = vi.hoisted(() => ({ told: [] as Array<Record<string, unknown>>, decided: [] as string[] }))
vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({ deliverAsks: () => Promise.resolve(1), markDecided: (_a: string, _id: string, line: string) => { h.decided.push(line); return Promise.resolve() }, loadDelivery: () => Promise.resolve(null) }))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: (a: Record<string, unknown>) => { h.told.push(a); return Promise.resolve({ stored: true, telegram: 'sent' }) } }))
vi.mock('./recommend', () => ({
  recommendAssignees: () => Promise.resolve({
    ranked: [{ userId: 'ravi', available: true, why: 'online' }],
    options: [{ key: 'agent:ravi', label: 'Ravi · 2 leads', recommended: true }, { key: 'pool', label: 'Leave in pool' }],
  }),
}))
vi.mock('./handover', () => ({ handOverLead: vi.fn(() => Promise.resolve({ assigned: true, name: 'Ravi', customerMessaged: false, note: 'Assigned to Ravi.' })) }))
vi.mock('../routing', () => ({ isAssignableMember: () => Promise.resolve(true) }))

import { db, resetDb } from './testkit'
import { calledSince, pickBigLeads, raiseBigLead, MAX_BIG_ASKS_PER_DAY, type BigLead } from './big-call'
import type { AtRiskRow } from '../at-risk'
import { core } from './core'
import { DECISION_DEFAULTS } from './settings'
import { applyDefault, staleReason } from './sweep'
import { optionCode } from './tokens'
import { handOverLead } from './handover'

const now = new Date('2026-12-29T06:00:00Z')
const settings = { ...DECISION_DEFAULTS, enabled: true }
const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000)

function row(over: Partial<AtRiskRow> = {}): AtRiskRow {
  return {
    id: 'l1', title: 'Course enquiry', contact_name: 'Anu Mathew', contact_id: 'ct1', source: 'whatsapp', conversation_id: 'cv1',
    score: 'warm', score_points: 80, assigned_to: 'anu', updated_at: now, last_customer_at: minsAgo(10), last_reply_at: null, overdue: 0,
    deals: [{ id: 'd1', currency: 'INR', value: 250000 }], ...over,
  }
}
const lines = new Map([['INR', 200000]])

beforeEach(() => {
  resetDb()
  h.told = []
  h.decided = []
  db.profile.rows.push({ user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul R' })
  db.lead.rows.push({ id: 'l1', account_id: 'acc', title: 'Course enquiry', assigned_to: 'anu', user_id: 'owner1', contact_id: 'ct1', status: 'new', converted_at: null, lost_at: null })
})

describe('which leads are big and writing now', () => {
  it('score 70+ and a deal in the top 10% of this business, written in the last hour', () => {
    const [b] = pickBigLeads([row()], lines, now)
    expect(b).toMatchObject({ id: 'l1', name: 'Anu', points: 80, deal: { currency: 'INR', amount: 250000 }, minutesAgo: 10 })
  })
  it('not: a smaller deal, a lower score, or a customer quiet for over an hour', () => {
    expect(pickBigLeads([row({ deals: [{ id: 'd', currency: 'INR', value: 150000 }] })], lines, now)).toHaveLength(0)
    expect(pickBigLeads([row({ score_points: 65 })], lines, now)).toHaveLength(0)
    expect(pickBigLeads([row({ last_customer_at: minsAgo(61) })], lines, now)).toHaveLength(0)
    expect(pickBigLeads([row({ score_points: null, score: 'hot' })], lines, now)).toHaveLength(0)
  })
  it('a deal in a currency with too few deals to compare does not count', () => {
    expect(pickBigLeads([row({ deals: [{ id: 'd', currency: 'AED', value: 999999 }] })], lines, now)).toHaveLength(0)
  })
  it('a business without enough deals: score 85+ alone', () => {
    expect(pickBigLeads([row({ score_points: 84, deals: [] })], new Map(), now)).toHaveLength(0)
    expect(pickBigLeads([row({ score_points: 90, deals: [] })], new Map(), now)[0]).toMatchObject({ deal: null })
  })
})

const big = (over: Partial<BigLead> = {}): BigLead => ({ id: 'l1', name: 'Anu', points: 80, deal: { currency: 'INR', amount: 250000 }, minutesAgo: 10, assignedTo: 'anu', contactId: 'ct1', conversationId: 'cv1', source: 'whatsapp', ...over })
const raise = (over: Partial<BigLead> = {}, day = '2026-12-29') => raiseBigLead({ accountId: 'acc', lead: big(over), ownerName: 'Anu Krishnan', dayKey: day, settings, now })

describe('asking', () => {
  it('owned: Ask <owner> to call (suggested) / I will call / Later, sent at once, nothing for the customer', async () => {
    expect(await raise()).toBe('asked')
    const [d] = db.leadAgentDecision.rows
    expect(d).toMatchObject({ kind: 'big_lead', urgent: true, lead_id: 'l1', recommendation: { owner_id: 'anu' } })
    const q = d.question as { options: Array<{ key: string; label: string; recommended?: boolean }>; fields: Array<{ label: string; value: string }> }
    expect(q.options.map((o) => o.key)).toEqual(['call_owner', 'call_me', 'snooze_30', 'snooze_60'])
    expect(q.options[0]).toMatchObject({ label: 'Ask Anu to call', recommended: true })
    for (const o of q.options) expect(o.label.length).toBeLessThanOrEqual(20)
    expect(q.fields.find((f) => f.label === 'Deal')?.value).toMatch(/2,50,000/)
  })
  it('nobody owns it: the people who could take it', async () => {
    await raise({ assignedTo: null })
    const q = db.leadAgentDecision.rows[0].question as { options: Array<{ key: string }> }
    expect(q.options.map((o) => o.key)).toEqual(['agent:ravi', 'call_me', 'snooze_30', 'snooze_60'])
  })
  it('once per lead per day, at most three a day', async () => {
    await raise()
    expect(await raise()).toBe('open')
    for (let i = 2; i <= 5; i++) await raise({ id: `l${i}` })
    expect(MAX_BIG_ASKS_PER_DAY).toBe(3)
    expect(db.leadAgentDecision.rows).toHaveLength(3)
  })
})

describe('answering', () => {
  const id = () => db.leadAgentDecision.rows[0].id as string
  it('Ask <owner> to call: a call follow-up for the owner and an urgent alert to them', async () => {
    await raise()
    const r = await core.answer({ accountId: 'acc', decisionId: id(), option: 'call_owner', actor: owner })
    expect(r.ok).toBe(true)
    expect(db.followUp.rows).toEqual([expect.objectContaining({ assigned_to: 'anu', lead_id: 'l1', due_at: expect.any(Date) })])
    expect(h.told).toEqual([expect.objectContaining({ userId: 'anu', urgent: true, link: '/leads/l1', kind: 'reminder' })])
    // Due a little ahead, so it is not overdue the moment it is made.
    expect((db.followUp.rows[0].due_at as Date).getTime()).toBeGreaterThan(Date.now())
  })
  it('Ask <owner> to call is refused when the lead changed hands', async () => {
    await raise()
    db.lead.rows[0].assigned_to = 'someone-else'
    const r = await core.answer({ accountId: 'acc', decisionId: id(), option: 'call_owner', actor: owner })
    expect(r.ok).toBe(false)
    expect(db.followUp.rows).toHaveLength(0)
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })
  it('I will call: the follow-up is for the person who answered', async () => {
    await raise()
    const r = await core.answer({ accountId: 'acc', decisionId: id(), option: 'call_me', actor: owner })
    expect(r.ok).toBe(true)
    expect(db.followUp.rows).toEqual([expect.objectContaining({ assigned_to: 'owner1' })])
    expect(h.told).toHaveLength(0)
  })
  it('I will call on a lead that is gone: refused, still open', async () => {
    await raise()
    db.lead.rows.length = 0
    const r = await core.answer({ accountId: 'acc', decisionId: id(), option: 'call_me', actor: owner })
    expect(r.ok).toBe(false)
    expect(db.followUp.rows).toHaveLength(0)
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
  })
  it('a person picked for an unowned big lead gets it and the call follow-up', async () => {
    db.lead.rows[0].assigned_to = null
    await raise({ assignedTo: null })
    const r = await core.answer({ accountId: 'acc', decisionId: id(), option: 'agent:ravi', actor: owner })
    expect(r.ok).toBe(true)
    expect(db.followUp.rows).toEqual([expect.objectContaining({ assigned_to: 'ravi' })])
    // Nothing is ever sent to the customer, whatever the hand-over setting says.
    expect(vi.mocked(handOverLead).mock.calls.at(-1)?.[0]).toMatchObject({ tellCustomer: false })
  })
  it('closes itself once somebody logs a call', async () => {
    await raise()
    db.leadActivity.rows.push({ id: 'a1', account_id: 'acc', lead_id: 'l1', type: 'call', created_at: new Date(Date.now() + 1000) })
    const reasons = await staleReason('acc', db.leadAgentDecision.rows as never)
    expect([...reasons.values()][0]).toMatch(/already called/)
  })
  it('closes itself when a phone call with the customer happened', async () => {
    await raise()
    db.call.rows.push({ id: 'c1', account_id: 'acc', contact_id: 'ct1', status: 'completed', direction: 'outbound', handled_by: 'agent', started_at: new Date(Date.now() + 1000) })
    const reasons = await staleReason('acc', db.leadAgentDecision.rows as never)
    expect([...reasons.values()][0]).toMatch(/already called/)
  })
  it('closes itself when the lead changed hands, or an unowned one was taken', async () => {
    await raise()
    db.lead.rows[0].assigned_to = 'someone-else'
    expect([...(await staleReason('acc', db.leadAgentDecision.rows as never)).values()][0]).toMatch(/changed hands/)
    resetDb()
    db.lead.rows.push({ id: 'l1', account_id: 'acc', title: 'x', assigned_to: null, contact_id: 'ct1', status: 'new', converted_at: null, lost_at: null })
    await raise({ assignedTo: null })
    expect((await staleReason('acc', db.leadAgentDecision.rows as never)).size).toBe(0)
    db.lead.rows[0].assigned_to = 'ravi'
    expect([...(await staleReason('acc', db.leadAgentDecision.rows as never)).values()][0]).toMatch(/changed hands/)
  })
  it('an inbound call the AI answered is not somebody calling them', async () => {
    db.call.rows.push({ id: 'c2', account_id: 'acc', contact_id: 'ct1', status: 'completed', direction: 'inbound', handled_by: 'ai', started_at: new Date(Date.now() - 1000) })
    expect((await calledSince('acc', [{ id: 'l1', contactId: 'ct1' }], new Date(Date.now() - 3_600_000))).size).toBe(0)
    db.call.rows.push({ id: 'c3', account_id: 'acc', contact_id: 'ct1', status: 'completed', direction: 'inbound', handled_by: 'agent', started_at: new Date(Date.now() - 1000) })
    expect((await calledSince('acc', [{ id: 'l1', contactId: 'ct1' }], new Date(Date.now() - 3_600_000))).size).toBe(1)
  })
  it('no answer: the owner gets the call follow-up; a lead nobody owns gets a note', async () => {
    await raise()
    const d = db.leadAgentDecision.rows[0]
    d.default_at = new Date(Date.now() - 1000); d.notified_at = new Date(Date.now() - 3_600_000); d.status = 'pending'
    expect(await applyDefault('acc', d as never, new Date())).toBe(true)
    expect(db.followUp.rows).toEqual([expect.objectContaining({ assigned_to: 'anu' })])
    resetDb()
    db.lead.rows.push({ id: 'l1', account_id: 'acc', title: 'x', assigned_to: null, contact_id: 'ct1', status: 'new', converted_at: null, lost_at: null })
    await raise({ assignedTo: null })
    expect(await applyDefault('acc', db.leadAgentDecision.rows[0] as never, new Date())).toBe(true)
    expect(db.followUp.rows).toHaveLength(0)
    expect(db.leadActivity.rows).toEqual([expect.objectContaining({ type: 'note', lead_id: 'l1' })])
  })
  it('a customer with no name is "the customer" in the summary', async () => {
    await raise({ name: 'A customer' })
    expect((db.leadAgentDecision.rows[0].question as { headline: string }).headline).toBe('Big lead writing now: call the customer?')
    const r = await core.answer({ accountId: 'acc', decisionId: db.leadAgentDecision.rows[0].id as string, option: 'call_me', actor: owner })
    expect(r.ok).toBe(true)
    expect(h.decided.at(-1)).toMatch(/^Jithul will call the customer/)
  })
  it('new buttons get new codes; the old ones keep theirs', () => {
    expect(optionCode('not_same', [])).toBe(113)
    expect(optionCode('call_owner', [])).toBe(114)
    expect(optionCode('call_me', [])).toBe(115)
  })
})

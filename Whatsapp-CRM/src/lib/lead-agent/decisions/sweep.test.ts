import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  teamOpen: true,
  alertsOn: true,
  delivered: [] as Array<{ ids: string[]; level: string }>,
  decided: [] as string[],
}))

vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: (_n: string, run: () => unknown) => run() }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: h.teamOpen, hours: null, back: null }) }))
vi.mock('../store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('./alerts-gate', () => ({ alertsEnabledFor: () => Promise.resolve(h.alertsOn) }))
vi.mock('./delivery', () => ({
  deliverAsks: (_acc: string, asks: Array<{ decisionId: string }>, level: string) => { h.delivered.push({ ids: asks.map((a) => a.decisionId), level }); return Promise.resolve(asks.length) },
  markDecided: (_acc: string, id: string, summary: string) => { h.decided.push(`${id}:${summary}`); return Promise.resolve() },
  loadDelivery: () => Promise.resolve(null),
}))

import { db, decisionRow, resetDb } from './testkit'
import { sweepAccountDecisions, sweepDecisions, STALE_DEFAULT_MS } from './sweep'

const T0 = new Date('2026-12-07T10:00:00Z')
const min = (n: number) => new Date(T0.getTime() + n * 60_000)

function settings(over: Record<string, unknown> = {}) {
  db.leadAgentSettings.reset([{ account_id: 'acc', mode: 'assist', decisions_enabled: true, ask_new_chat_leads: 'ask', escalate_after_minutes: 15, default_after_minutes: 120, batch_minutes: 30, ...over }])
}
const row = (id: string) => db.leadAgentDecision.rows.find((r) => r.id === id)!
const sent = () => h.delivered.flatMap((d) => d.ids)

beforeEach(() => {
  resetDb(); h.teamOpen = true; h.alertsOn = true; h.delivered = []; h.decided = []
  settings()
  db.profile.reset([
    { user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul K' },
    { user_id: 'sup1', account_id: 'acc', account_role: 'supervisor', full_name: 'Sunil P' },
  ])
  db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: null, contact_id: 'ct-lead', status: 'new', converted_at: null, lost_at: null }])
})

describe('sending', () => {
  it('an urgent question goes at once, even with the team off, and starts its clocks', async () => {
    h.teamOpen = false
    db.leadAgentDecision.reset([decisionRow({ id: 'u1', kind: 'assign', urgent: true, lead_id: 'l1' })])
    await sweepAccountDecisions('acc', T0)
    expect(h.delivered).toEqual([{ ids: ['u1'], level: 'owner' }])
    expect(row('u1').notified_at).toEqual(T0)
    expect(row('u1').escalate_at).toEqual(min(15))
    expect(row('u1').default_at).toEqual(min(120))
  })

  it('non-urgent questions go as ONE message of at most 5, then wait for the next batch time', async () => {
    settings({ escalate_after_minutes: 240, default_after_minutes: 1440 })
    db.leadAgentDecision.reset(Array.from({ length: 7 }, (_, i) => decisionRow({ id: `m${i}`, contact_id: `c${i}`, created_at: min(-60 + i) })))
    await sweepAccountDecisions('acc', T0)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].ids).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    await sweepAccountDecisions('acc', min(5))
    expect(h.delivered).toHaveLength(1)
    await sweepAccountDecisions('acc', min(31))
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1].ids).toEqual(['m5', 'm6'])
  })

  it('batch 0 sends each round at once', async () => {
    settings({ batch_minutes: 0 })
    db.leadAgentDecision.reset([decisionRow({ id: 'a', contact_id: 'c1' })])
    await sweepAccountDecisions('acc', T0)
    db.leadAgentDecision.rows.push(decisionRow({ id: 'b', contact_id: 'c2' }))
    await sweepAccountDecisions('acc', min(1))
    expect(sent()).toEqual(['a', 'b'])
  })

  it('non-urgent questions wait while the team is off or alerts are off; urgent ones still start their clocks when alerts are off', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'q1' }), decisionRow({ id: 'u1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null })])
    h.teamOpen = false
    await sweepAccountDecisions('acc', T0)
    expect(sent()).toEqual(['u1'])
    expect(row('q1').notified_at).toBeNull()
    h.teamOpen = true; h.alertsOn = false
    await sweepAccountDecisions('acc', min(1))
    expect(sent()).toEqual(['u1'])
    expect(row('q1').notified_at).toBeNull()
  })

  it('a question that could never be sent expires after a week', async () => {
    h.alertsOn = false
    db.leadAgentDecision.reset([decisionRow({ id: 'old', created_at: new Date(T0.getTime() - 8 * 86_400_000) })])
    await sweepAccountDecisions('acc', T0)
    expect(row('old').status).toBe('expired')
  })
})

describe('escalation, then the safe default', () => {
  const asked = (over: Record<string, unknown>) => decisionRow({ notified_at: T0, escalate_at: min(15), default_at: min(120), ...over })

  it('no answer in time: supervisors are asked once; then, after the default time, the safe default applies', async () => {
    db.leadAgentDecision.reset([asked({ id: 'e1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null })])
    await sweepAccountDecisions('acc', min(10))
    expect(h.delivered).toEqual([])
    await sweepAccountDecisions('acc', min(16))
    expect(row('e1').level).toBe('supervisor')
    expect(h.delivered).toEqual([{ ids: ['e1'], level: 'supervisor' }])
    await sweepAccountDecisions('acc', min(20))
    expect(h.delivered).toHaveLength(1)
    await sweepAccountDecisions('acc', min(121))
    expect(row('e1')).toMatchObject({ status: 'defaulted', decided_via: 'default', decided_by: null })
    expect(h.decided.some((d) => d.startsWith('e1:No answer — I left it in the pool'))).toBe(true)
    // The lead stays in the pool.
    expect(db.lead.rows[0].assigned_to).toBeNull()
  })

  it('with no supervisors nobody is asked again, but the default still comes', async () => {
    db.profile.reset([{ user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul K' }])
    db.leadAgentDecision.reset([asked({ id: 'e2', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null })])
    await sweepAccountDecisions('acc', min(16))
    expect(h.delivered).toEqual([])
    await sweepAccountDecisions('acc', min(121))
    expect(row('e2').status).toBe('defaulted')
  })

  it('make_lead defaults to "not a lead": no lead is made', async () => {
    db.leadAgentDecision.reset([asked({ id: 'm1' })])
    await sweepAccountDecisions('acc', min(121))
    expect(row('m1').status).toBe('defaulted')
    expect(db.lead.rows).toHaveLength(1)
    expect(h.decided.some((d) => d.startsWith('m1:No answer — I did not make it a lead'))).toBe(true)
  })

  it('unknown_answer defaults to a follow-up for the lead owner and NO customer message', async () => {
    db.leadAgentDecision.reset([asked({
      id: 'k1', kind: 'unknown_answer', urgent: true, lead_id: 'l1',
      question: { headline: 'Anu asked', fields: [], options: [], customer_question: 'What is the fee?' },
    })])
    await sweepAccountDecisions('acc', min(121))
    expect(row('k1').status).toBe('defaulted')
    expect(db.followUp.rows).toHaveLength(1)
    expect(db.followUp.rows[0]).toMatchObject({ account_id: 'acc', lead_id: 'l1', user_id: 'owner1' })
    expect(db.followUp.rows[0].due_at).toEqual(min(121 + 60))
    expect(String(db.followUp.rows[0].note)).toContain('No message was sent to the customer')
  })

  it('a default that is more than a day overdue (the server was down) expires instead of acting', async () => {
    db.leadAgentDecision.reset([asked({ id: 'x1', kind: 'unknown_answer', lead_id: 'l1', default_at: min(120) })])
    await sweepAccountDecisions('acc', new Date(min(120).getTime() + STALE_DEFAULT_MS + 60_000))
    expect(row('x1').status).toBe('expired')
    expect(db.followUp.rows).toHaveLength(0)
  })

  it('a question answered in the meantime is never defaulted', async () => {
    db.leadAgentDecision.reset([asked({ id: 'a1', status: 'answered', decided_by: 'owner1', decided_via: 'app' })])
    await sweepAccountDecisions('acc', min(500))
    expect(row('a1').status).toBe('answered')
  })
})

describe('snooze', () => {
  it('a snoozed question is left alone until its time, then asked again', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 's1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null, status: 'snoozed', snooze_until: min(30), notified_at: T0, escalate_at: min(45), default_at: min(150) })])
    await sweepAccountDecisions('acc', min(20))
    expect(h.delivered).toEqual([])
    expect(row('s1').status).toBe('snoozed')
    await sweepAccountDecisions('acc', min(31))
    expect(row('s1').status).toBe('pending')
    expect(h.delivered).toEqual([{ ids: ['s1'], level: 'owner' }])
    // It is not escalated or defaulted until its own (shifted) clocks run out.
    await sweepAccountDecisions('acc', min(40))
    expect(row('s1').level).toBe('owner')
    await sweepAccountDecisions('acc', min(46))
    expect(row('s1').level).toBe('supervisor')
  })

  it('a snoozed question is never defaulted while snoozed', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 's2', kind: 'make_lead', status: 'snoozed', snooze_until: min(600), notified_at: T0, default_at: min(100) })])
    await sweepAccountDecisions('acc', min(200))
    expect(row('s2').status).toBe('snoozed')
  })
})

describe('questions that are no longer needed', () => {
  it('an assign question whose lead already has an owner, or a chat that became a lead, is closed', async () => {
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'agent1', contact_id: 'ct1', status: 'new', converted_at: null, lost_at: null }])
    db.leadAgentDecision.reset([
      decisionRow({ id: 'g1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: 'ct1', notified_at: T0 }),
      decisionRow({ id: 'g2', kind: 'make_lead', contact_id: 'ct1' }),
    ])
    await sweepAccountDecisions('acc', min(1))
    expect(row('g1').status).toBe('cancelled')
    expect(row('g2').status).toBe('cancelled')
    expect(h.delivered).toEqual([])
  })

  it('switching the feature off closes every open question', async () => {
    settings({ decisions_enabled: false })
    db.leadAgentDecision.reset([decisionRow({ id: 'o1' }), decisionRow({ id: 'o2', contact_id: 'c2', status: 'snoozed', snooze_until: min(30) })])
    await sweepAccountDecisions('acc', T0)
    expect(row('o1').status).toBe('cancelled')
    expect(row('o2').status).toBe('cancelled')
  })

  it('the sweep only visits workspaces that have an open question', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'v1', status: 'answered' })])
    expect(await sweepDecisions(T0)).toEqual({ accounts: 0, actions: 0 })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  teamOpen: true,
  alertsOn: true,
  /** How many people each send reaches (0 = nobody could be reached). */
  reach: 1,
  delivered: [] as Array<{ ids: string[]; level: string }>,
  decided: [] as string[],
}))

vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: (_n: string, run: () => unknown) => run() }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: h.teamOpen, hours: null, back: null }) }))
vi.mock('../store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('./alerts-gate', () => ({ alertsEnabledFor: () => Promise.resolve(h.alertsOn) }))
vi.mock('./delivery', () => ({
  deliverAsks: (_acc: string, asks: Array<{ decisionId: string }>, level: string) => { h.delivered.push({ ids: asks.map((a) => a.decisionId), level }); return Promise.resolve(h.reach) },
  markDecided: (_acc: string, id: string, summary: string) => { h.decided.push(`${id}:${summary}`); return Promise.resolve() },
  loadDelivery: () => Promise.resolve(null),
}))

import { db, decisionRow, resetDb } from './testkit'
import { sweepAccountDecisions } from './sweep'

const T0 = new Date('2026-12-07T10:00:00Z')
const min = (n: number) => new Date(T0.getTime() + n * 60_000)
const row = (id: string) => db.leadAgentDecision.rows.find((r) => r.id === id)!

beforeEach(() => {
  resetDb(); h.teamOpen = true; h.alertsOn = true; h.reach = 1; h.delivered = []; h.decided = []
  db.leadAgentSettings.reset([{ account_id: 'acc', mode: 'assist', decisions_enabled: true, ask_new_chat_leads: 'ask', escalate_after_minutes: 15, default_after_minutes: 120, batch_minutes: 30 }])
  db.profile.reset([
    { user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul K' },
    { user_id: 'sup1', account_id: 'acc', account_role: 'supervisor', full_name: 'Sunil P' },
  ])
  db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: null, contact_id: 'ct-lead', status: 'new', converted_at: null, lost_at: null }])
})

describe('accuracy #1: a question that reached nobody is not "sent"', () => {
  it('an urgent question that reached nobody starts no clocks and is tried again the next minute', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'u1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null })])
    h.reach = 0
    await sweepAccountDecisions('acc', T0)
    expect(row('u1').notified_at).toBeNull()
    expect(row('u1').default_at).toBeNull()
    await sweepAccountDecisions('acc', min(1))
    expect(h.delivered).toHaveLength(2)
    h.reach = 1
    await sweepAccountDecisions('acc', min(2))
    expect(row('u1').notified_at).toEqual(min(2))
    expect(row('u1').default_at).toEqual(min(122))
  })

  it('a question nobody could be reached about is never defaulted off a phantom send', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'u2', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null })])
    h.reach = 0
    await sweepAccountDecisions('acc', T0)
    await sweepAccountDecisions('acc', min(500))
    expect(row('u2').status).toBe('pending')
  })

  it('a non-urgent batch that reached nobody is not stamped and goes again', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'q1', contact_id: 'c1' })])
    h.reach = 0
    await sweepAccountDecisions('acc', T0)
    expect(row('q1').notified_at).toBeNull()
    expect(row('q1').batch_sent_at).toBeNull()
    h.reach = 1
    await sweepAccountDecisions('acc', min(1))
    expect(row('q1').notified_at).toEqual(min(1))
  })
})

describe('accuracy #3: a snoozed question that is asked again gets fresh clocks', () => {
  it('a non-urgent one is not escalated or defaulted the minute after it comes back', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 's1', status: 'snoozed', snooze_until: min(-1), notified_at: min(-200), escalate_at: min(-185), default_at: min(-80) })])
    await sweepAccountDecisions('acc', T0)
    expect(row('s1').status).toBe('pending')
    await sweepAccountDecisions('acc', min(1))
    expect(row('s1').level).toBe('owner')
    expect(row('s1').status).toBe('pending')
    expect(row('s1').escalate_at).toEqual(min(15))
  })
})

describe('accuracy #6: a question asked again goes to the people it was last asked of', () => {
  it('an escalated, snoozed urgent question is re-asked at supervisor level', async () => {
    db.leadAgentDecision.reset([decisionRow({ id: 'r1', kind: 'assign', urgent: true, lead_id: 'l1', contact_id: null, level: 'supervisor', status: 'snoozed', snooze_until: min(-1), notified_at: min(-30), escalate_at: min(-20), default_at: min(90) })])
    await sweepAccountDecisions('acc', T0)
    expect(h.delivered[0]).toEqual({ ids: ['r1'], level: 'supervisor' })
  })
})

describe('accuracy #4: a question the team already answered in the chat is closed', () => {
  const ask = (id: string) => decisionRow({ id, kind: 'unknown_answer', urgent: true, lead_id: 'l1', conversation_id: 'cv1', notified_at: T0, escalate_at: min(15), default_at: min(120), created_at: T0 })
  it('an agent message after the question was asked cancels it', async () => {
    db.leadAgentDecision.reset([ask('k1')])
    db.message.reset([{ id: 'm1', conversation_id: 'cv1', sender_type: 'agent', created_at: min(5), deleted_at: null }])
    await sweepAccountDecisions('acc', min(6))
    expect(row('k1').status).toBe('cancelled')
  })
  it('only the customer writing again does not', async () => {
    db.leadAgentDecision.reset([ask('k2')])
    db.message.reset([{ id: 'm2', conversation_id: 'cv1', sender_type: 'customer', created_at: min(5), deleted_at: null }])
    await sweepAccountDecisions('acc', min(6))
    expect(row('k2').status).toBe('pending')
  })
  it('an agent message from before the question was asked does not', async () => {
    db.leadAgentDecision.reset([ask('k3')])
    db.message.reset([{ id: 'm3', conversation_id: 'cv1', sender_type: 'agent', created_at: min(-5), deleted_at: null }])
    await sweepAccountDecisions('acc', min(6))
    expect(row('k3').status).toBe('pending')
  })
})

describe('a default whose follow-up could not be made is tried again', () => {
  it('stays open until the follow-up exists', async () => {
    db.leadAgentDecision.reset([decisionRow({
      id: 'f1', kind: 'unknown_answer', urgent: true, lead_id: 'l1', notified_at: T0, escalate_at: min(15), default_at: min(120),
      question: { headline: 'Anu asked', fields: [], options: [], customer_question: 'What is the fee?' },
    })])
    const spy = vi.spyOn(db.followUp, 'create').mockRejectedValueOnce(new Error('db blip'))
    await sweepAccountDecisions('acc', min(121))
    expect(row('f1').status).toBe('pending')
    expect(db.followUp.rows).toHaveLength(0)
    expect(h.decided.some((d) => d.startsWith('f1:'))).toBe(false)
    await sweepAccountDecisions('acc', min(122))
    expect(row('f1').status).toBe('defaulted')
    expect(db.followUp.rows).toHaveLength(1)
    spy.mockRestore()
  })
})

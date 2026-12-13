import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as string[],
  sendFacts: {} as Record<string, unknown>,
  /** Runs while the send rules are being read: between "read the question" and "claim it". */
  duringChecks: null as null | (() => void),
  assignable: true,
  afterAssignable: null as null | (() => void),
  audits: [] as Array<Record<string, unknown>>,
  recorded: [] as Array<Record<string, unknown>>,
  handOver: { assigned: true, name: 'Ravi', customerMessaged: false, note: 'Assigned to Ravi.' } as { assigned: boolean; name: string; customerMessaged: boolean; note: string },
}))

vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: (_c: unknown, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({ markDecided: vi.fn(() => Promise.resolve()), deliverAsks: vi.fn(() => Promise.resolve(1)), loadDelivery: vi.fn(() => Promise.resolve(null)) }))
vi.mock('./handover', () => ({ handOverLead: vi.fn(() => Promise.resolve(h.handOver)) }))
vi.mock('./make-lead', () => ({ createLeadFromChat: vi.fn(() => Promise.resolve({ id: 'l-new', created: true })) }))
vi.mock('./recommend', () => ({
  recommendAssignees: vi.fn(() => Promise.resolve({
    ranked: [{ userId: 'agent1' }],
    options: [{ key: 'agent:11111111-1111-4111-8111-111111111111', label: 'Ravi · 2 leads', recommended: true }, { key: 'pool', label: 'Leave in pool' }],
  })),
}))
vi.mock('./lead-context', () => ({
  loadLeadContext: vi.fn(() => Promise.resolve({
    chat: { conversationId: 'cv1' },
    deps: {
      sendFacts: () => { h.duringChecks?.(); return Promise.resolve(h.sendFacts) },
      send: (kind: string, text: string) => { h.calls.push(`send:${kind}:${text}`); return Promise.resolve() },
      timeline: () => Promise.resolve(),
    },
  })),
}))
vi.mock('../routing', () => ({ isAssignableMember: () => { const r = h.assignable; h.afterAssignable?.(); return Promise.resolve(r) } }))
vi.mock('@/lib/agents/assign', () => ({ recordAssignment: (a: Record<string, unknown>) => { h.recorded.push(a); return Promise.resolve() } }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => Promise.resolve() }))
vi.mock('@/lib/ai/accuracy-rules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/accuracy-rules')>('@/lib/ai/accuracy-rules')
  return { ...actual, accuracyRulesFor: () => Promise.resolve({ ...actual.DEFAULT_ACCURACY_RULES, blocked_phrases: [] }) }
})
vi.mock('@/lib/ai/knowledge-insights/qa', () => ({
  MAX_QUESTION: 1000,
  cleanQa: (q: string, a: string) => ({ question: q.trim(), answer: a.trim() }),
  createQaEntry: vi.fn(() => Promise.resolve({ id: 'kb1' })),
}))

import { db, decisionRow, resetDb } from './testkit'
import { core } from './core'
import type { DecisionActor } from './contract'
import { handOverLead } from './handover'
import { SAMPLE_QUESTION } from './sample'

const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }
const admin = { userId: 'admin1', firstName: 'Meera', via: 'whatsapp' as const }
const AGENT_KEY = 'agent:11111111-1111-4111-8111-111111111111' as const
const open = { channel: 'whatsapp', customerStarted: true, optInStatus: 'opted_in', doNotDisturb: false, windowOpen: true }

const unknownQuestion = (over: Record<string, unknown> = {}) => decisionRow({
  kind: 'unknown_answer', urgent: true, lead_id: 'l1',
  question: {
    headline: 'Anu asked something the AI cannot answer', fields: [{ label: 'Customer', value: 'Anu' }],
    options: [{ key: 'reply_now', label: 'Reply now' }, { key: 'assign_someone', label: 'Assign to someone' }, { key: 'not_now', label: 'Not now' }, { key: 'snooze_30', label: 'Snooze 30 min' }],
    customer_question: 'What is the fee for the diploma?',
  },
  ...over,
})
const typed = (id: string, text: string, actor: DecisionActor = owner) => core.answerWithText({ accountId: 'acc', decisionId: id, text, actor })
const press = (id: string, option: never | string, actor: DecisionActor = owner, extra: Record<string, unknown> = {}) => core.answer({ accountId: 'acc', decisionId: id, option: option as never, actor, ...extra } as never)
const rowOf = (id: unknown) => db.leadAgentDecision.rows.find((r) => r.id === id)!
// Owner approved test change 2026-12-13: a Send / Edit button carries the reply version it was made for.
const ver = (id: unknown) => ({ pendingVersion: (rowOf(id).answer as { pending_v?: number }).pending_v })
const sends = () => h.calls.filter((c) => c.startsWith('send:'))

beforeEach(() => {
  resetDb()
  h.calls = []; h.sendFacts = { ...open }; h.duringChecks = null; h.assignable = true; h.afterAssignable = null; h.audits = []; h.recorded = []
  h.handOver = { assigned: true, name: 'Ravi', customerMessaged: false, note: 'Assigned to Ravi.' }
  vi.mocked(handOverLead).mockClear()
  db.profile.reset([
    { user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul K' },
    { user_id: 'admin1', account_id: 'acc', account_role: 'admin', full_name: 'Meera S' },
  ])
  db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: null, contact_id: 'ct1', source: 'whatsapp' }])
})

describe('M1: Send sends only a reply the person pressing it wrote', () => {
  it('another admin cannot send the owner\'s typed reply, and is told who must', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.', owner)
    const r = await press(row.id as string, 'send_reply', admin, ver(row.id))
    expect(r).toMatchObject({ ok: false })
    expect((r as { message: string }).message).toContain('Jithul')
    expect(sends()).toEqual([])
    expect(rowOf(row.id).status).toBe('pending')
  })

  it('the person who wrote it can still send it', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.', owner)
    expect(await press(row.id as string, 'send_reply', owner, ver(row.id))).toMatchObject({ ok: true })
    expect(sends()).toEqual(['send:text:The fee is on our website.'])
  })

  it('a reply replaced between the checks and the claim is not sent', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.', owner)
    h.duringChecks = () => { rowOf(row.id).answer = { pending_reply: 'Something else entirely', pending_by: 'owner1', pending_v: 9 } }
    const r = await press(row.id as string, 'send_reply', owner)
    expect(r).toMatchObject({ ok: false })
    expect(sends()).toEqual([])
    expect(rowOf(row.id).status).toBe('pending')
  })
})

describe('a second typed reply replaces the first', () => {
  it('the Send button of the older reply says there is a newer one, and sends nothing', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const first = await typed(row.id as string, 'First wording of the answer.')
    const v1 = (first as { next?: { pendingVersion?: number } }).next?.pendingVersion
    await typed(row.id as string, 'Second, better wording.')
    const r = await press(row.id as string, 'send_reply', owner, { pendingVersion: v1 })
    expect(r).toMatchObject({ ok: false })
    expect((r as { message: string }).message).toMatch(/newer reply/i)
    expect(sends()).toEqual([])
  })

  it('the newest reply\'s button works', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'First wording of the answer.')
    const second = await typed(row.id as string, 'Second, better wording.')
    const v2 = (second as { next?: { pendingVersion?: number } }).next?.pendingVersion
    expect(await press(row.id as string, 'send_reply', owner, { pendingVersion: v2 })).toMatchObject({ ok: true })
    expect(sends()).toEqual(['send:text:Second, better wording.'])
  })
})

describe('L6: Telegram and WhatsApp answers are audit-logged', () => {
  const ops = () => h.audits.map((a) => (a.meta as { op?: string })?.op)
  it('a typed answer, "Assign to someone" and Edit each leave an audit entry', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await press(row.id as string, 'assign_someone')
    await typed(row.id as string, 'The fee is on our website.')
    await press(row.id as string, 'edit_reply', owner, ver(row.id))
    expect(ops()).toEqual(expect.arrayContaining(['lead_agent_decision_assign_list', 'lead_agent_decision_typed_answer', 'lead_agent_decision_edit_reply']))
  })
  it('the in-app route audits for itself, so the core adds nothing for the app', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.', { userId: 'owner1', firstName: 'Jithul', via: 'app' })
    expect(ops()).toEqual([])
  })
})

describe('accuracy #2: assigning a lead that already has an owner (unknown_answer)', () => {
  const assignedLead = () => db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'agentOld', contact_id: 'ct1', source: 'whatsapp' }])
  it('moves the lead to the person chosen and records the change', async () => {
    assignedLead()
    const row = unknownQuestion({ question: { ...unknownQuestion().question as object, options: [{ key: AGENT_KEY, label: 'Ravi' }, { key: 'snooze_30', label: 'Snooze' }] } })
    db.leadAgentDecision.reset([row])
    const r = await press(row.id as string, AGENT_KEY)
    expect(r).toMatchObject({ ok: true })
    expect(db.lead.rows[0].assigned_to).toBe('11111111-1111-4111-8111-111111111111')
    expect(h.recorded[0]).toMatchObject({ previousUserId: 'agentOld', newUserId: '11111111-1111-4111-8111-111111111111', source: 'lead_agent' })
    expect(rowOf(row.id).status).toBe('answered')
  })
  it('if the owner changed meanwhile, nothing is changed and the question stays open', async () => {
    assignedLead()
    h.afterAssignable = () => { db.lead.rows[0].assigned_to = 'someoneElse' }
    const row = unknownQuestion({ question: { ...unknownQuestion().question as object, options: [{ key: AGENT_KEY, label: 'Ravi' }, { key: 'snooze_30', label: 'Snooze' }] } })
    db.leadAgentDecision.reset([row])
    const r = await press(row.id as string, AGENT_KEY)
    expect(r).toMatchObject({ ok: false })
    expect(db.lead.rows[0].assigned_to).toBe('someoneElse')
    expect(rowOf(row.id).status).toBe('pending')
  })
})

describe('accuracy #5: a person who cannot take leads does not close the question', () => {
  it('the question stays open and the owner is told to choose someone else', async () => {
    h.handOver = { assigned: false, name: '', customerMessaged: false, note: 'That person can no longer take leads.' }
    const row = decisionRow({ kind: 'assign', urgent: true, lead_id: 'l1', question: { headline: 'Who?', fields: [{ label: 'Lead', value: 'Anu' }], options: [{ key: AGENT_KEY, label: 'Ravi' }, { key: 'pool', label: 'Pool' }] } })
    db.leadAgentDecision.reset([row])
    const r = await press(row.id as string, AGENT_KEY)
    expect(r).toMatchObject({ ok: false, code: 'blocked' })
    expect(rowOf(row.id).status).toBe('pending')
  })
  it('a lead somebody else already took still closes the question (nothing left to decide)', async () => {
    h.handOver = { assigned: false, name: '', customerMessaged: false, note: 'The lead already has an owner, so nothing was changed.' }
    const row = decisionRow({ kind: 'assign', urgent: true, lead_id: 'l1', question: { headline: 'Who?', fields: [{ label: 'Lead', value: 'Anu' }], options: [{ key: AGENT_KEY, label: 'Ravi' }, { key: 'pool', label: 'Pool' }] } })
    db.leadAgentDecision.reset([row])
    expect(await press(row.id as string, AGENT_KEY)).toMatchObject({ ok: true })
    expect(rowOf(row.id).status).toBe('answered')
  })
})

describe('accuracy #9: the sample question changes nothing', () => {
  it('every button answers "Test — nothing changed" and has no side effect', async () => {
    for (const option of ['not_lead', 'pool']) {
      const row = decisionRow({ dedupe_key: `sample:1:${option}`, kind: 'make_lead', contact_id: null, conversation_id: null, question: SAMPLE_QUESTION })
      db.leadAgentDecision.reset([row])
      const r = await press(row.id as string, option)
      expect(r).toMatchObject({ ok: true, message: 'Test — nothing changed' })
    }
    expect(handOverLead).not.toHaveBeenCalled()
    expect(db.followUp.rows).toHaveLength(0)
  })
})

describe('assign list stays as first built', () => {
  it('pressing "Assign to someone" again does not rebuild the people', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await press(row.id as string, 'assign_someone')
    const built = JSON.stringify((rowOf(row.id).question as { options: unknown }).options)
    const { recommendAssignees } = await import('./recommend')
    vi.mocked(recommendAssignees).mockClear()
    await press(row.id as string, 'assign_someone')
    expect(vi.mocked(recommendAssignees)).not.toHaveBeenCalled()
    expect(JSON.stringify((rowOf(row.id).question as { options: unknown }).options)).toBe(built)
  })
})

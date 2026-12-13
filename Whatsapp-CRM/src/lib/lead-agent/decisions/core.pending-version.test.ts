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

// Owner approved test change 2026-12-13: Send / Send + save / Edit refuse a missing or old reply version.
const ver = (id: unknown) => ({ pendingVersion: (rowOf(id).answer as { pending_v?: number }).pending_v })
const msg = (r: unknown) => (r as { message: string }).message
describe('pending reply version is required when a reply is waiting', () => {
  it('a Send with no version is refused when the stored reply has one', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    for (const option of ['send_reply', 'send_reply_save', 'edit_reply']) {
      const r = await press(row.id as string, option)
      expect(r).toMatchObject({ ok: false })
      expect(msg(r)).toMatch(/newer reply/i)
    }
    expect(sends()).toEqual([])
    expect(rowOf(row.id).status).toBe('pending')
  })

  it('an old version is refused, the current one works', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const first = await typed(row.id as string, 'First wording.')
    const v1 = (first as { next?: { pendingVersion?: number } }).next?.pendingVersion
    const second = await typed(row.id as string, 'Second wording.')
    const v2 = (second as { next?: { pendingVersion?: number } }).next?.pendingVersion
    expect(await press(row.id as string, 'send_reply', owner, { pendingVersion: v1 })).toMatchObject({ ok: false })
    expect(await press(row.id as string, 'send_reply', owner, { pendingVersion: v2 })).toMatchObject({ ok: true })
    expect(sends()).toEqual(['send:text:Second wording.'])
  })

  it('a reply stored without a version (older rows) can still be sent', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    delete (rowOf(row.id).answer as Record<string, unknown>).pending_v
    expect(await press(row.id as string, 'send_reply')).toMatchObject({ ok: true })
    expect(sends()).toEqual(['send:text:The fee is on our website.'])
  })
})

describe('the reply counter never starts over', () => {
  it('after Edit the next reply gets a new version, so the old Send button is refused', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const first = await typed(row.id as string, 'Reply A.')
    const v1 = (first as { next?: { pendingVersion?: number } }).next?.pendingVersion
    expect(await press(row.id as string, 'edit_reply', owner, { pendingVersion: v1 })).toMatchObject({ ok: true })
    const second = await typed(row.id as string, 'Reply B.')
    const v2 = (second as { next?: { pendingVersion?: number } }).next?.pendingVersion
    expect(v2).not.toBe(v1)
    expect(await press(row.id as string, 'send_reply', owner, { pendingVersion: v1 })).toMatchObject({ ok: false })
    expect(sends()).toEqual([])
    expect(await press(row.id as string, 'send_reply', owner, { pendingVersion: v2 })).toMatchObject({ ok: true })
  })
  it('Edit does not drop a newer draft that arrived after its button was made', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Reply A.')
    // Between reading the question and writing it back, a newer reply is stored.
    h.duringChecks = null
    const stale = rowOf(row.id)
    const realUpdate = db.leadAgentDecision.updateMany
    db.leadAgentDecision.updateMany = async (a: Parameters<typeof realUpdate>[0]) => {
      stale.answer = { pending_reply: 'Reply C.', pending_by: 'owner1', pending_v: 9 }
      db.leadAgentDecision.updateMany = realUpdate
      return realUpdate(a)
    }
    const r = await press(row.id as string, 'edit_reply', owner, ver(row.id))
    expect(r).toMatchObject({ ok: false })
    expect((rowOf(row.id).answer as { pending_reply?: string }).pending_reply).toBe('Reply C.')
  })
})

describe('re-review: lost races and the counter', () => {
  it('an Edit that loses to a newer draft says there is a newer reply', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Reply A.')
    const stale = rowOf(row.id)
    const realUpdate = db.leadAgentDecision.updateMany
    db.leadAgentDecision.updateMany = async (a: Parameters<typeof realUpdate>[0]) => {
      stale.answer = { pending_reply: 'Reply C.', pending_by: 'owner1', pending_v: 9 }
      db.leadAgentDecision.updateMany = realUpdate
      return realUpdate(a)
    }
    const r = await press(row.id as string, 'edit_reply', owner, ver(row.id))
    expect(msg(r)).toMatch(/newer reply/i)
  })

  it('two typed replies at once: the loser is told, nothing is overwritten', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Reply A.')
    const target = rowOf(row.id)
    const realUpdate = db.leadAgentDecision.updateMany
    db.leadAgentDecision.updateMany = async (a: Parameters<typeof realUpdate>[0]) => {
      target.answer = { pending_reply: 'Admin reply.', pending_by: 'admin1', pending_v: 2 }
      db.leadAgentDecision.updateMany = realUpdate
      return realUpdate(a)
    }
    const r = await typed(row.id as string, 'Owner second reply.')
    expect(r).toMatchObject({ ok: false })
    expect(msg(r)).toMatch(/newer reply/i)
    expect((rowOf(row.id).answer as { pending_reply?: string }).pending_reply).toBe('Admin reply.')
  })

  it('the counter does not wrap after 90 replies', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Reply A.')
    ;(rowOf(row.id).answer as { pending_v?: number }).pending_v = 90
    const r = await typed(row.id as string, 'Reply B.')
    expect((r as { next?: { pendingVersion?: number } }).next?.pendingVersion).toBe(91)
  })
})

describe('first typed reply and conflicts', () => {
  it('two first replies at once: the second is refused as a conflict and the first stays', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const target = rowOf(row.id)
    const realUpdate = db.leadAgentDecision.updateMany
    db.leadAgentDecision.updateMany = async (a: Parameters<typeof realUpdate>[0]) => {
      target.answer = { pending_reply: 'Admin first.', pending_by: 'admin1', pending_v: 1 }
      db.leadAgentDecision.updateMany = realUpdate
      return realUpdate(a)
    }
    const r = await typed(row.id as string, 'Owner first.')
    expect(r).toMatchObject({ ok: false, code: 'conflict' })
    expect((rowOf(row.id).answer as { pending_reply?: string }).pending_reply).toBe('Admin first.')
  })
  it('a lost version race is a conflict (HTTP 409)', async () => {
    const { statusOfFailure } = await import('./api')
    expect(statusOfFailure('conflict' as never)).toBe(409)
  })
  it('the counter restarts only after 999 replies', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Reply A.')
    ;(rowOf(row.id).answer as { pending_v?: number }).pending_v = 999
    const r = await typed(row.id as string, 'Reply B.')
    expect((r as { next?: { pendingVersion?: number } }).next?.pendingVersion).toBe(1)
  })
})

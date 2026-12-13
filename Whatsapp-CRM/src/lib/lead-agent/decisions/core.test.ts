import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as string[],
  sendFacts: {} as Record<string, unknown>,
  sendFails: false,
  chatConversationId: 'cv1' as string | null,
  blockedPhrases: [] as string[],
}))

vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn(() => Promise.resolve()), auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({
  markDecided: vi.fn(() => Promise.resolve()),
  deliverAsks: vi.fn(() => Promise.resolve(1)),
  loadDelivery: vi.fn(() => Promise.resolve(null)),
}))
vi.mock('./handover', () => ({
  handOverLead: vi.fn(() => Promise.resolve({ assigned: true, name: 'Ravi', customerMessaged: true, note: 'Assigned to Ravi. The customer was told.' })),
}))
vi.mock('./make-lead', () => ({ createLeadFromChat: vi.fn(() => { h.calls.push('lead'); return Promise.resolve({ id: 'l-new', created: true }) }) }))
vi.mock('./recommend', () => ({
  recommendAssignees: vi.fn(() => Promise.resolve({
    ranked: [{ userId: 'agent1' }],
    options: [{ key: 'agent:11111111-1111-4111-8111-111111111111', label: 'Ravi · 2 leads', recommended: true }, { key: 'pool', label: 'Leave in pool' }],
  })),
}))
vi.mock('./lead-context', () => ({
  loadLeadContext: vi.fn(() => Promise.resolve({
    chat: { conversationId: h.chatConversationId },
    deps: {
      sendFacts: () => Promise.resolve(h.sendFacts),
      send: (kind: string, text: string) => { h.calls.push(`send:${kind}:${text}`); return h.sendFails ? Promise.reject(new Error('meta down')) : Promise.resolve() },
      timeline: () => Promise.resolve(),
    },
  })),
}))
vi.mock('@/lib/ai/accuracy-rules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/accuracy-rules')>('@/lib/ai/accuracy-rules')
  return { ...actual, accuracyRulesFor: () => Promise.resolve({ ...actual.DEFAULT_ACCURACY_RULES, blocked_phrases: h.blockedPhrases }) }
})
vi.mock('@/lib/ai/knowledge-insights/owner-suggestion', () => ({
  queueOwnerAnswerSuggestion: vi.fn((a: { question: string; answer: string }) => { h.calls.push(`kb:${a.question}|${a.answer}|suggestion`); return Promise.resolve('queued') }),
}))
vi.mock('@/lib/ai/knowledge-insights/qa', () => ({
  MAX_QUESTION: 1000,
  cleanQa: (q: string, a: string) => ({ question: q.trim(), answer: a.trim() }),
  createQaEntry: vi.fn((...a: unknown[]) => { h.calls.push(`kb:${a.slice(1).join('|')}`); return Promise.resolve({ id: 'kb1' }) }),
}))

import { db, decisionRow, resetDb } from './testkit'
import { core } from './core'
import type { DecisionActor } from './contract'
import { handOverLead } from './handover'
import { createQaEntry } from '@/lib/ai/knowledge-insights/qa'
import { queueOwnerAnswerSuggestion } from '@/lib/ai/knowledge-insights/owner-suggestion'
import { createLeadFromChat } from './make-lead'
import { markDecided } from './delivery'

const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }
const admin = { userId: 'admin1', firstName: 'Meera', via: 'whatsapp' as const }
const sup = { userId: 'sup1', firstName: 'Sunil', via: 'telegram' as const }
const agent = { userId: 'agent1', firstName: 'Ravi', via: 'app' as const }

const openFacts = { channel: 'whatsapp', customerStarted: true, optInStatus: 'opted_in', doNotDisturb: false, windowOpen: true }

function seedPeople() {
  db.profile.reset([
    { user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul K' },
    { user_id: 'admin1', account_id: 'acc', account_role: 'admin', full_name: 'Meera S' },
    { user_id: 'sup1', account_id: 'acc', account_role: 'supervisor', full_name: 'Sunil P' },
    { user_id: 'agent1', account_id: 'acc', account_role: 'agent', full_name: 'Ravi N' },
    { user_id: 'other1', account_id: 'other-acc', account_role: 'owner', full_name: 'Zed' },
  ])
}

const unknownQuestion = (over: Record<string, unknown> = {}) => decisionRow({
  kind: 'unknown_answer', urgent: true, lead_id: 'l1',
  customer_question: undefined,
  question: {
    headline: 'Anu asked something the AI cannot answer',
    fields: [{ label: 'Customer', value: 'Anu' }],
    options: [{ key: 'reply_now', label: 'Reply now' }, { key: 'assign_someone', label: 'Assign to someone' }, { key: 'not_now', label: 'Not now' }, { key: 'snooze_30', label: 'Snooze 30 min' }],
    customer_question: 'What is the fee for the diploma? Call …4567',
  },
  ...over,
})

// Owner approved test change 2026-12-13: a Send / Edit button carries the reply version it was made for.
const currentVersion = (id: string) => {
  const v = (db.leadAgentDecision.rows.find((r) => r.id === id)?.answer as { pending_v?: number } | null | undefined)?.pending_v
  return typeof v === 'number' ? { pendingVersion: v } : {}
}
const status = (id: unknown) => db.leadAgentDecision.rows.find((r) => r.id === id)!.status

beforeEach(() => {
  resetDb(); seedPeople()
  h.calls = []; h.sendFacts = { ...openFacts }; h.sendFails = false; h.chatConversationId = 'cv1'; h.blockedPhrases = []
  vi.mocked(handOverLead).mockClear(); vi.mocked(createQaEntry).mockClear(); vi.mocked(markDecided).mockClear()
  db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: null, contact_id: 'ct1', source: 'whatsapp' }])
})

describe('who may answer', () => {
  it('an agent, a stranger and a member of another workspace are refused, and nothing changes', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    for (const userId of ['agent1', 'ghost', 'other1']) {
      const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: { ...agent, userId } })
      expect(r).toMatchObject({ ok: false, code: 'not_allowed' })
    }
    expect(status(row.id)).toBe('pending')
    expect(h.calls).toEqual([])
  })

  it('a supervisor may answer only after the ask was escalated to supervisors', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    expect(await core.mayAnswer({ accountId: 'acc', decisionId: row.id as string, userId: 'sup1' })).toBe(false)
    expect(await core.mayAnswer({ accountId: 'acc', decisionId: row.id as string, userId: 'admin1' })).toBe(true)
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_lead', actor: sup })).toMatchObject({ ok: false, code: 'not_allowed' })
    db.leadAgentDecision.rows[0].level = 'supervisor'
    expect(await core.mayAnswer({ accountId: 'acc', decisionId: row.id as string, userId: 'sup1' })).toBe(true)
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_lead', actor: sup })).toMatchObject({ ok: true })
    expect(status(row.id)).toBe('answered')
  })

  it('a decision of another workspace is not found', async () => {
    const row = decisionRow({ account_id: 'other-acc' }); db.leadAgentDecision.reset([row])
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_lead', actor: owner })).toMatchObject({ ok: false, code: 'not_found' })
  })

  it('a choice that is not on offer is refused', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'pool', actor: owner })).toMatchObject({ ok: false, code: 'bad_option' })
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'send_reply', actor: owner })).toMatchObject({ ok: false, code: 'bad_option' })
    expect(status(row.id)).toBe('pending')
  })
})

describe('one winner', () => {
  it('two people answering at once: exactly one wins and the loser is told the winner’s first name', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    const [a, b] = await Promise.all([
      core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: owner }),
      core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_lead', actor: admin }),
    ])
    const results = [a, b]
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    const loser = results.find((r) => !r.ok)!
    expect(loser).toMatchObject({ ok: false, code: 'already_decided' })
    expect(loser.message).toContain('Jithul')
    // The lead is made only by the winner.
    expect(h.calls.filter((c) => c === 'lead').length).toBeLessThanOrEqual(1)
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered', decided_by: 'owner1', decided_via: 'telegram' })
  })

  it('"Make it a lead" names who approved, and the question remembers the lead it made', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: owner })
    expect(createLeadFromChat).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'acc', contactId: 'ct1', approvedBy: 'Jithul' }))
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered', lead_id: 'l-new' })
  })

  it('pressing twice does it once; an expired or cancelled question says so', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    expect((await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: owner })).ok).toBe(true)
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: owner })).toMatchObject({ ok: false, code: 'already_decided' })
    expect(h.calls.filter((c) => c === 'lead')).toHaveLength(1)
    db.leadAgentDecision.rows[0].status = 'expired'
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'make_lead', actor: owner })).toMatchObject({ ok: false, code: 'expired', message: 'This question has expired.' })
  })
})

describe('snooze', () => {
  it('snoozes for the time pressed and moves the escalate and default clocks by the same time', async () => {
    const at = Date.now()
    const row = decisionRow({ notified_at: new Date(at), escalate_at: new Date(at + 15 * 60_000), default_at: new Date(at + 120 * 60_000) })
    db.leadAgentDecision.reset([row])
    const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'snooze_30', actor: owner })
    expect(r.ok).toBe(true)
    const after = db.leadAgentDecision.rows[0]
    expect(after.status).toBe('snoozed')
    expect((after.snooze_until as Date).getTime() - at).toBeGreaterThanOrEqual(30 * 60_000 - 1000)
    expect((after.escalate_at as Date).getTime() - at).toBeGreaterThanOrEqual(45 * 60_000 - 1000)
    expect((after.default_at as Date).getTime() - at).toBeGreaterThanOrEqual(150 * 60_000 - 1000)
    // A snoozed question can still be answered.
    expect((await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_lead', actor: owner })).ok).toBe(true)
  })
})

describe('assign answers', () => {
  const assignRow = () => decisionRow({
    kind: 'assign', urgent: true, lead_id: 'l1',
    question: {
      headline: 'Who should take Anu?', fields: [{ label: 'Lead', value: 'Anu' }],
      options: [{ key: 'agent:11111111-1111-4111-8111-111111111111', label: 'Ravi · 2 leads', recommended: true }, { key: 'pool', label: 'Leave in pool' }, { key: 'snooze_30', label: 'Snooze 30 min' }],
    },
  })

  it('choosing a person hands the lead over once', async () => {
    const row = assignRow(); db.leadAgentDecision.reset([row])
    const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:11111111-1111-4111-8111-111111111111', actor: owner })
    expect(r).toMatchObject({ ok: true })
    expect(handOverLead).toHaveBeenCalledTimes(1)
    expect(vi.mocked(handOverLead).mock.calls[0][0]).toMatchObject({ accountId: 'acc', leadId: 'l1', toUserId: '11111111-1111-4111-8111-111111111111', decidedBy: 'owner1' })
    const again = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:11111111-1111-4111-8111-111111111111', actor: admin })
    expect(again).toMatchObject({ ok: false, code: 'already_decided' })
    expect(handOverLead).toHaveBeenCalledTimes(1)
  })

  it('leave in pool assigns nobody', async () => {
    const row = assignRow(); db.leadAgentDecision.reset([row])
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'pool', actor: owner })).toMatchObject({ ok: true })
    expect(handOverLead).not.toHaveBeenCalled()
    expect(status(row.id)).toBe('answered')
  })

  it('an agent that is not in the stored options cannot be picked', async () => {
    const row = assignRow(); db.leadAgentDecision.reset([row])
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:22222222-2222-4222-8222-222222222222', actor: owner })).toMatchObject({ ok: false, code: 'bad_option' })
    expect(handOverLead).not.toHaveBeenCalled()
  })
})

describe('unknown_answer: the customer is messaged only after Send', () => {
  const typed = (decisionId: string, text: string, actor: DecisionActor = owner) => core.answerWithText({ accountId: 'acc', decisionId, text, actor })
  const press = (decisionId: string, option: 'send_reply' | 'send_reply_save' | 'edit_reply' | 'not_now' | 'reply_now', actor: DecisionActor = owner) => core.answer({ accountId: 'acc', decisionId, option, actor, ...currentVersion(decisionId) })

  it('typing an answer sends nothing: it is shown back with Send, Send + save and Edit, and nothing is claimed', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const r = await typed(row.id as string, 'The diploma fee is as per the fee sheet. Please visit us.')
    expect(r.ok).toBe(true)
    const next = (r as { next?: { pendingReply?: string; options: Array<{ key: string }> } }).next!
    expect(next.pendingReply).toContain('diploma fee')
    expect(next.options.map((o) => o.key)).toEqual(['send_reply', 'send_reply_save', 'edit_reply'])
    expect(h.calls).toEqual([])
    expect(status(row.id)).toBe('pending')
  })

  it('Reply now only asks for the answer: nothing is claimed or sent', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    expect(await press(row.id as string, 'reply_now')).toMatchObject({ ok: true })
    expect(status(row.id)).toBe('pending')
    expect(h.calls).toEqual([])
  })

  it('Send goes out on the recorded chat and nothing goes to the knowledge review list', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    const r = await press(row.id as string, 'send_reply')
    expect(r).toMatchObject({ ok: true })
    expect(h.calls).toEqual(['send:text:The fee is on our website.'])
    expect(queueOwnerAnswerSuggestion).not.toHaveBeenCalled()
    expect(createQaEntry).not.toHaveBeenCalled()
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered', decided_via: 'telegram' })
  })

  it('Send + save goes out, then the question and answer wait in the knowledge review list (never usable knowledge)', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    const r = await press(row.id as string, 'send_reply_save')
    expect(r).toMatchObject({ ok: true })
    expect(h.calls).toEqual(['send:text:The fee is on our website.', 'kb:What is the fee for the diploma? Call …4567|The fee is on our website.|suggestion'])
    expect(createQaEntry).not.toHaveBeenCalled()
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'answered', decided_via: 'telegram' })
  })

  it('two Send presses at once send the customer one message', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    const [a, b] = await Promise.all([press(row.id as string, 'send_reply_save', owner), press(row.id as string, 'send_reply_save', admin)])
    expect([a, b].filter((x) => x.ok)).toHaveLength(1)
    expect(h.calls.filter((c) => c.startsWith('send:'))).toHaveLength(1)
    expect(h.calls.filter((c) => c.startsWith('kb:'))).toHaveLength(1)
  })

  it.each([
    ['do-not-disturb', { doNotDisturb: true }],
    ['opted out', { optInStatus: 'opted_out' }],
    ['the 24-hour window closed', { windowOpen: false }],
    ['a chat the customer did not start', { channel: 'telegram', customerStarted: false }],
  ])('blocked by %s: nothing is sent, no Knowledge Base entry, and the question stays open', async (_name, facts) => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    h.sendFacts = { ...openFacts, ...facts }
    const r = await press(row.id as string, 'send_reply')
    expect(r).toMatchObject({ ok: false, code: 'blocked' })
    expect(h.calls).toEqual([])
    expect(createQaEntry).not.toHaveBeenCalled()
    expect(queueOwnerAnswerSuggestion).not.toHaveBeenCalled()
    expect(status(row.id)).toBe('pending')
  })

  it('a send that fails goes back to waiting and never reaches the Knowledge Base', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    h.sendFails = true
    expect(await press(row.id as string, 'send_reply_save')).toMatchObject({ ok: false, code: 'error' })
    expect(queueOwnerAnswerSuggestion).not.toHaveBeenCalled()
    expect(db.leadAgentDecision.rows[0]).toMatchObject({ status: 'pending', decided_by: null })
    expect((db.leadAgentDecision.rows[0].answer as { pending_reply?: string }).pending_reply).toBe('The fee is on our website.')
    h.sendFails = false
    expect(await press(row.id as string, 'send_reply_save')).toMatchObject({ ok: true })
    expect(queueOwnerAnswerSuggestion).toHaveBeenCalledTimes(1)
  })

  it('the chat is the one the question came from, not whatever is newest now', async () => {
    const row = unknownQuestion({ conversation_id: 'cv1' }); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    h.chatConversationId = 'cv-other'
    expect(await press(row.id as string, 'send_reply')).toMatchObject({ ok: false, code: 'blocked' })
    expect(h.calls).toEqual([])
  })

  it('Send + save masks the customer\'s name and phone number in the question that is queued', async () => {
    const q = unknownQuestion().question as Record<string, unknown>
    const row = unknownQuestion({ question: { ...q, customer_question: 'Hi I am Anu, what is the fee? My number is 9876543210' } }); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    expect(await press(row.id as string, 'send_reply_save')).toMatchObject({ ok: true })
    const arg = vi.mocked(queueOwnerAnswerSuggestion).mock.calls[0][0]
    expect(arg.question).not.toMatch(/Anu|9876543210/)
    expect(arg.question).toContain('fee')
  })

  it('Send + save still sends, but queues nothing, when the owner\'s answer carries a phone number or e-mail', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'Call Ravi on 9847012345 or write to ravi@example.com.')
    const r = await press(row.id as string, 'send_reply_save')
    expect(r).toMatchObject({ ok: true })
    expect(h.calls.filter((c) => c.startsWith('send:'))).toHaveLength(1)
    expect(queueOwnerAnswerSuggestion).not.toHaveBeenCalled()
    expect((r as { message: string }).message).toMatch(/personal details/i)
  })

  it('Edit drops the typed answer and goes back to the original choices', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    await typed(row.id as string, 'The fee is on our website.')
    expect(await press(row.id as string, 'edit_reply')).toMatchObject({ ok: true })
    const q = db.leadAgentDecision.rows[0].question as { options: Array<{ key: string }> }
    expect(q.options.map((o) => o.key)).toContain('reply_now')
    expect(await press(row.id as string, 'send_reply')).toMatchObject({ ok: false, code: 'bad_option' })
  })

  it('an Aadhaar number, a one-time code, a blocked phrase or too much text is refused before anything is stored', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    h.blockedPhrases = ['guaranteed']
    for (const text of ['Your Aadhaar is 2345 6789 0123', 'Your OTP is 482913', 'Admission is guaranteed', 'x'.repeat(1001), '   ']) {
      expect(await typed(row.id as string, text)).toMatchObject({ ok: false, code: 'bad_option' })
    }
    expect((db.leadAgentDecision.rows[0].answer ?? null)).toBeNull()
    // A price is allowed: the owner may state it.
    expect(await typed(row.id as string, 'The fee is Rs 45,000 for the diploma.')).toMatchObject({ ok: true })
  })

  it('only a question from a customer can be answered by typing, and only by an owner or admin', async () => {
    const row = decisionRow(); db.leadAgentDecision.reset([row])
    expect(await typed(row.id as string, 'hello')).toMatchObject({ ok: false, code: 'bad_option' })
    const u = unknownQuestion(); db.leadAgentDecision.reset([u])
    expect(await typed(u.id as string, 'hello', agent)).toMatchObject({ ok: false, code: 'not_allowed' })
  })

  it('Not now sets a follow-up for the lead owner and sends nothing', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    expect(await press(row.id as string, 'not_now')).toMatchObject({ ok: true })
    expect(db.followUp.rows).toHaveLength(1)
    expect(db.followUp.rows[0]).toMatchObject({ account_id: 'acc', lead_id: 'l1', user_id: 'owner1' })
    expect(h.calls).toEqual([])
  })

  it('Assign to someone shows the people to choose from and keeps the question open', async () => {
    const row = unknownQuestion(); db.leadAgentDecision.reset([row])
    const r = await press(row.id as string, 'assign_someone' as never)
    expect(r.ok).toBe(true)
    expect((r as { next?: { options: Array<{ key: string }> } }).next!.options.some((o) => o.key.startsWith('agent:'))).toBe(true)
    expect(status(row.id)).toBe('pending')
  })
})

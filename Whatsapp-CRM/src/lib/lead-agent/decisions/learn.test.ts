import { beforeEach, describe, expect, it, vi } from 'vitest'

// 1b extra: learn the owner's answers — 10 in a row that took the suggestion, ask once, then decide alone with Undo.
const h = vi.hoisted(() => ({ decided: [] as string[], delivered: 0, assigned: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({
  deliverAsks: () => { h.delivered++; return Promise.resolve(1) },
  markDecided: (_a: string, _id: string, line: string) => { h.decided.push(line); return Promise.resolve() },
  loadDelivery: () => Promise.resolve(null),
}))
vi.mock('./handover', () => ({ handOverLead: vi.fn(() => Promise.resolve({ assigned: true, name: 'Ravi', customerMessaged: false, note: 'Assigned to Ravi.' })) }))
vi.mock('./reassign', () => ({ reassignLead: vi.fn((a: Record<string, unknown>) => Promise.resolve({ assigned: true, name: a.toUserId === 'anu' ? 'Anu' : 'Ravi', customerMessaged: false, note: 'Moved.' })) }))
vi.mock('./make-lead', () => ({ createLeadFromChat: vi.fn(() => Promise.resolve({ id: 'l-new', created: true })) }))
vi.mock('@/lib/agents/assign', () => ({ recordAssignment: (a: Record<string, unknown>) => { h.assigned.push(a); return Promise.resolve('ev1') } }))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: () => Promise.resolve({ stored: true }) }))
vi.mock('../routing', () => ({ isAssignableMember: () => Promise.resolve(true) }))

import { db, decisionRow, resetDb } from './testkit'
import { core } from './core'
import { autoPick, decideIfLearned, offerIfLearned, streakReady, STREAK, tookSuggestion } from './learn'
import { raiseDecisionCounted } from './raise'
import { DECISION_DEFAULTS } from './settings'
import { applyDefault, staleReason } from './sweep'
import { optionCode } from './tokens'
import { summariseDecisions, type DecisionReportRow } from './report'
import { handOverLead } from './handover'
import { reassignLead } from './reassign'
import { createLeadFromChat } from './make-lead'
import type { StoredQuestion } from './store'

const now = new Date('2026-12-30T06:00:00Z')
const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }
const RAVI = 'agent:ravi'
const assignQ = (recommended = true): StoredQuestion => ({
  headline: 'Who should take Anu?',
  fields: [{ label: 'Lead', value: 'Anu Mathew' }],
  options: [{ key: RAVI, label: 'Ravi', recommended }, { key: 'agent:sara', label: 'Sara' }, { key: 'pool', label: 'Leave in pool' }],
})
const makeQ = (yes = true): StoredQuestion => ({
  headline: 'Anu wrote on WhatsApp: is this a lead?',
  fields: [{ label: 'Customer', value: 'Anu' }],
  options: [{ key: 'make_lead', label: 'Make it a lead', ...(yes ? { recommended: true } : {}) }, { key: 'not_lead', label: 'Not a lead' }, { key: 'write_reply', label: 'Write a reply' }],
})

/** `n` answered questions of a kind, newest first at the end of the list's times. */
function answered(n: number, kind: string, option: (i: number) => string, q: () => StoredQuestion, from = new Date('2026-12-20T00:00:00Z')) {
  for (let i = 0; i < n; i++) {
    db.leadAgentDecision.rows.push(decisionRow({
      kind, status: 'answered', question: q(), answer: { option: option(i) }, decided_by: 'owner1', decided_via: 'telegram',
      decided_at: new Date(from.getTime() + i * 60_000), dedupe_key: `${kind}:${i}:${from.getTime()}`,
    }))
  }
}

beforeEach(() => {
  resetDb()
  h.decided = []
  h.delivered = 0
  h.assigned = []
  vi.mocked(handOverLead).mockClear()
  vi.mocked(reassignLead).mockClear()
  vi.mocked(createLeadFromChat).mockClear()
  db.profile.rows.push(
    { user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul R' },
    { user_id: 'sup1', account_id: 'acc', account_role: 'supervisor', full_name: 'Sam S' },
    { user_id: 'ravi', account_id: 'acc', account_role: 'agent', full_name: 'Ravi K' },
    { user_id: 'anu', account_id: 'acc', account_role: 'agent', full_name: 'Anu P' },
  )
  db.leadAgentSettings.rows.push({ account_id: 'acc', mode: 'assist', decisions_enabled: true })
  db.lead.rows.push({ id: 'l1', account_id: 'acc', title: 'Course enquiry', assigned_to: null, contact_id: 'ct1', status: 'new', converted_at: null })
})

describe('counting', () => {
  it('the suggestion it may take alone: a person, Make it a lead, Ask <owner> to call; never pool, not a lead or snooze', () => {
    expect(autoPick(assignQ().options)).toBe(RAVI)
    expect(autoPick(makeQ().options)).toBe('make_lead')
    expect(autoPick([{ key: 'call_owner', recommended: true }])).toBe('call_owner')
    expect(autoPick([{ key: 'pool', recommended: true }])).toBeNull()
    expect(autoPick([{ key: 'not_lead', recommended: true }])).toBeNull()
    expect(autoPick(makeQ(false).options)).toBeNull()
  })
  it('took it or not; no suggestion = not counted', () => {
    expect(tookSuggestion({ question: assignQ(), answer: { option: RAVI } })).toBe(true)
    expect(tookSuggestion({ question: assignQ(), answer: { option: 'agent:sara' } })).toBe(false)
    expect(tookSuggestion({ question: assignQ(false), answer: { option: RAVI } })).toBeNull()
  })
  it('ready only when the newest 10 with a suggestion all took it', () => {
    const took = { question: assignQ(), answer: { option: RAVI } }
    const other = { question: assignQ(), answer: { option: 'pool' } }
    const none = { question: assignQ(false), answer: { option: RAVI } }
    expect(streakReady(Array(STREAK).fill(took))).toBe(true)
    expect(streakReady(Array(STREAK - 1).fill(took))).toBe(false)
    expect(streakReady([...Array(STREAK - 1).fill(took), other, took])).toBe(false)
    expect(streakReady([none, ...Array(STREAK).fill(took), other])).toBe(true)
  })
})

describe('asking once', () => {
  it('the 10th answer that took the suggestion asks "Shall I decide these myself?" once, for owners only', async () => {
    answered(9, 'make_lead', () => 'make_lead', () => makeQ())
    const q = decisionRow({ kind: 'make_lead', question: makeQ(), contact_id: 'ct1' })
    db.leadAgentDecision.rows.push(q)
    const r = await core.answer({ accountId: 'acc', decisionId: q.id as string, option: 'make_lead', actor: owner })
    expect(r.ok).toBe(true)
    const offers = db.leadAgentDecision.rows.filter((d) => d.kind === 'auto_rule')
    expect(offers).toHaveLength(1)
    expect(offers[0]).toMatchObject({ recommendation: { grp: 'make_lead' }, urgent: false })
    expect((offers[0].question as { options: Array<{ key: string; label: string }> }).options.map((o) => o.key)).toEqual(['auto_yes', 'auto_no'])
    for (const o of (offers[0].question as { options: Array<{ label: string }> }).options) expect(o.label.length).toBeLessThanOrEqual(20)
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ grp: 'make_lead', status: 'asked' })
    // Asked already: not again.
    expect(await offerIfLearned('acc', 'make_lead', now)).toBe(false)
    expect(db.leadAgentDecision.rows.filter((d) => d.kind === 'auto_rule')).toHaveLength(1)
  })
  it('not after 9, not when one of the 10 went another way, not for the sample question', async () => {
    answered(9, 'assign', () => RAVI, () => assignQ())
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
    answered(1, 'assign', () => 'pool', () => assignQ(), new Date('2026-12-21T00:00:00Z'))
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
    resetDb()
    db.leadAgentSettings.rows.push({ account_id: 'acc', mode: 'assist', decisions_enabled: true })
    answered(9, 'assign', () => RAVI, () => assignQ())
    db.leadAgentDecision.rows.push(decisionRow({ kind: 'assign', status: 'answered', question: assignQ(), answer: { option: RAVI }, decided_via: 'app', decided_by: 'owner1', decided_at: new Date('2026-12-22T00:00:00Z'), dedupe_key: 'sample:x' }))
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
  })
  it('answers the AI gave itself or the no-answer default never count', async () => {
    for (let i = 0; i < STREAK; i++) {
      db.leadAgentDecision.rows.push(decisionRow({ kind: 'assign', status: 'answered', question: assignQ(), answer: { option: RAVI }, decided_via: i % 2 ? 'auto' : 'default', decided_at: new Date(now.getTime() - i * 60_000), dedupe_key: `x${i}` }))
    }
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
  })
  it('stuck-lead answers count with who-gets-it answers (one kind: who should take a lead)', async () => {
    answered(5, 'assign', () => RAVI, () => assignQ())
    answered(5, 'stuck_lead', () => RAVI, () => assignQ(), new Date('2026-12-21T00:00:00Z'))
    expect(await offerIfLearned('acc', 'stuck_lead', now)).toBe(true)
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ grp: 'assign', status: 'asked' })
  })
  it('Yes turns it on in the name of who said yes; No keeps asking and a new run of 10 is needed', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    await offerIfLearned('acc', 'assign', now)
    const offer = db.leadAgentDecision.rows.find((d) => d.kind === 'auto_rule')!
    const no = await core.answer({ accountId: 'acc', decisionId: offer.id as string, option: 'auto_no', actor: owner })
    expect(no.ok).toBe(true)
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ status: 'declined', changed_by: 'owner1' })
    // The old answers are before the No: no offer until 10 new ones.
    expect(await offerIfLearned('acc', 'assign', new Date(now.getTime() + 60_000))).toBe(false)
    answered(STREAK, 'assign', () => RAVI, () => assignQ(), new Date(Date.now() + 60_000))
    expect(await offerIfLearned('acc', 'assign', new Date(Date.now() + 3_600_000))).toBe(true)
    const again = db.leadAgentDecision.rows.filter((d) => d.kind === 'auto_rule' && d.status === 'pending')[0]
    const yes = await core.answer({ accountId: 'acc', decisionId: again.id as string, option: 'auto_yes', actor: owner })
    expect(yes.ok).toBe(true)
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ status: 'on', changed_by: 'owner1' })
  })
  it('a supervisor cannot answer it, even if it were passed to supervisors', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    await offerIfLearned('acc', 'assign', now)
    const offer = db.leadAgentDecision.rows.find((d) => d.kind === 'auto_rule')!
    offer.level = 'supervisor'
    const r = await core.answer({ accountId: 'acc', decisionId: offer.id as string, option: 'auto_yes', actor: { userId: 'sup1', firstName: 'Sam', via: 'telegram' } })
    expect(r).toMatchObject({ ok: false, code: 'not_allowed' })
    expect(db.leadAgentAutoRule.rows[0].status).toBe('asked')
  })
  it('no answer in time: it keeps asking (declined)', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    await offerIfLearned('acc', 'assign', now)
    const offer = db.leadAgentDecision.rows.find((d) => d.kind === 'auto_rule')!
    expect(await applyDefault('acc', offer as never, now)).toBe(true)
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ status: 'declined', changed_by: null })
  })
})

function ruleOn(grp: string, by = 'owner1') {
  db.leadAgentAutoRule.rows.push({ id: `r-${grp}`, account_id: 'acc', grp, status: 'on', changed_by: by, changed_at: new Date('2026-12-25T00:00:00Z'), note: null })
}
const settings = { ...DECISION_DEFAULTS, enabled: true }
const raiseAssign = (q = assignQ()) => raiseDecisionCounted({
  accountId: 'acc', kind: 'assign', urgent: true, leadId: 'l1', conversationId: 'cv1', contactId: 'ct1', question: q,
  recommendation: { user_id: 'ravi' }, dedupeKey: `assign:l1:${Math.random()}`, settings, now,
})

describe('what review found', () => {
  it('the sweep does not close "Shall I decide these myself?" (it is about no lead)', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    await offerIfLearned('acc', 'assign', now)
    const offer = db.leadAgentDecision.rows.find((d) => d.kind === 'auto_rule')!
    expect((await staleReason('acc', [offer as never])).has(offer.id as string)).toBe(false)
  })
  it('an offer closed without an answer (expired) can be made again after a new run of 10', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    await offerIfLearned('acc', 'assign', now)
    db.leadAgentDecision.rows.find((d) => d.kind === 'auto_rule')!.status = 'expired'
    const changed = db.leadAgentAutoRule.rows[0].changed_at as Date
    expect(await offerIfLearned('acc', 'assign', new Date(changed.getTime() + 1))).toBe(false)
    answered(STREAK, 'assign', () => RAVI, () => assignQ(), new Date(changed.getTime() + 60_000))
    expect(await offerIfLearned('acc', 'assign', new Date(changed.getTime() + 3_600_000))).toBe(true)
    expect(db.leadAgentDecision.rows.filter((d) => d.kind === 'auto_rule')).toHaveLength(2)
  })
  it("a supervisor's answers never count toward the owner's 10", async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    for (const d of db.leadAgentDecision.rows) d.decided_by = 'sup1'
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
  })
  it('no offer in Suggest or Off, where it never decides', async () => {
    answered(STREAK, 'assign', () => RAVI, () => assignQ())
    db.leadAgentSettings.rows[0].mode = 'suggest'
    expect(await offerIfLearned('acc', 'assign', now)).toBe(false)
    expect(db.leadAgentAutoRule.rows).toHaveLength(0)
  })
  it('the lead already had an owner: no "I gave it to" notice, nothing to undo', async () => {
    ruleOn('assign')
    vi.mocked(handOverLead).mockResolvedValueOnce({ assigned: false, name: '', customerMessaged: false, note: 'The lead already has an owner, so nothing was changed.' })
    const r = await raiseAssign()
    expect(r.decided).toBe(true)
    expect(db.leadAgentDecision.rows.find((x) => x.kind === 'assign')!.answer).toMatchObject({ assigned: false })
    expect(db.leadAgentDecision.rows.filter((x) => x.kind === 'auto_done')).toHaveLength(0)
  })
  it('the contact already had a lead: no "Made X a lead" notice', async () => {
    ruleOn('make_lead')
    vi.mocked(createLeadFromChat).mockResolvedValueOnce({ id: 'l1', created: false })
    const row = decisionRow({ kind: 'make_lead', question: makeQ(), contact_id: 'ct1', dedupe_key: 'make_lead:cv7' })
    db.leadAgentDecision.rows.push(row)
    expect(await decideIfLearned(row as never, now)).toBe(true)
    expect(db.leadAgentDecision.rows.filter((x) => x.kind === 'auto_done')).toHaveLength(0)
  })
})

describe('deciding alone', () => {
  it('when allowed: takes its own suggestion at once, asks nobody, and tells the owners with OK / Undo', async () => {
    ruleOn('assign')
    const r = await raiseAssign()
    expect(r.decided).toBe(true)
    expect(h.delivered).toBe(0)
    const d = db.leadAgentDecision.rows.find((x) => x.kind === 'assign')!
    expect(d).toMatchObject({ status: 'answered', decided_via: 'auto', decided_by: 'owner1', answer: { option: RAVI, user_id: 'ravi' } })
    // Nobody in the loop: the customer is not told a name that an Undo could take away.
    expect(vi.mocked(handOverLead).mock.calls[0][0]).toMatchObject({ leadId: 'l1', toUserId: 'ravi', decidedBy: 'owner1', tellCustomer: false })
    const notice = db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
    expect(notice).toMatchObject({ urgent: false, status: 'pending', lead_id: 'l1', recommendation: { grp: 'assign', decision_id: d.id, option: RAVI, to_user: 'ravi' } })
    const q = notice.question as { headline: string; options: Array<{ key: string }> }
    expect(q.headline).toBe('I decided: Gave Anu to Ravi')
    expect(q.options.map((o) => o.key)).toEqual(['auto_ok', 'auto_undo'])
    expect(h.decided.some((l) => l.endsWith('decided by Lead AI'))).toBe(true)
    // Its own answer never starts a new offer.
    expect(db.leadAgentDecision.rows.filter((x) => x.kind === 'auto_rule')).toHaveLength(0)
  })
  it('asks as usual: not allowed, no suggestion, Suggest mode, or decisions off', async () => {
    expect((await raiseAssign()).decided).toBeUndefined()
    resetDb()
    db.profile.rows.push({ user_id: 'owner1', account_id: 'acc', account_role: 'owner', full_name: 'Jithul R' })
    db.lead.rows.push({ id: 'l1', account_id: 'acc', assigned_to: null, status: 'new' })
    ruleOn('assign')
    db.leadAgentSettings.rows.push({ account_id: 'acc', mode: 'suggest', decisions_enabled: true })
    const fresh = async (q = assignQ()) => {
      db.leadAgentDecision.rows = [] // each raise must reach the check, not stop at "one is already open"
      const r = await raiseAssign(q)
      expect(r.row).not.toBeNull()
      return r
    }
    expect((await fresh()).decided).toBeUndefined()
    db.leadAgentSettings.rows[0].mode = 'autopilot'
    db.leadAgentSettings.rows[0].decisions_enabled = false
    expect((await fresh()).decided).toBeUndefined()
    db.leadAgentSettings.rows[0].decisions_enabled = true
    expect((await fresh(assignQ(false))).decided).toBeUndefined()
    expect(vi.mocked(handOverLead)).not.toHaveBeenCalled()
    // And with everything in place it does decide: the checks above are what stopped it.
    expect((await fresh()).decided).toBe(true)
  })
  it('the person who allowed it is no longer an owner or admin: it stops and asks', async () => {
    ruleOn('assign', 'sup1')
    expect((await raiseAssign()).decided).toBeUndefined()
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ status: 'stopped' })
    expect(h.delivered).toBe(1)
  })
  it('a hand-over that fails leaves the question open for people', async () => {
    ruleOn('assign')
    vi.mocked(handOverLead).mockResolvedValueOnce({ assigned: false, name: '', customerMessaged: false, note: 'That person can no longer take leads.' })
    const r = await raiseAssign()
    expect(r.decided).toBeUndefined()
    expect(db.leadAgentDecision.rows.find((x) => x.kind === 'assign')!.status).toBe('pending')
    expect(db.leadAgentDecision.rows.filter((x) => x.kind === 'auto_done')).toHaveLength(0)
  })
  it('a new chat: makes the lead itself and the lead is linked to the notice', async () => {
    ruleOn('make_lead')
    const row = decisionRow({ kind: 'make_lead', question: makeQ(), contact_id: 'ct1', dedupe_key: 'make_lead:cv1' })
    db.leadAgentDecision.rows.push(row)
    expect(await decideIfLearned(row as never, now)).toBe(true)
    expect(vi.mocked(createLeadFromChat).mock.calls[0][0]).toMatchObject({ userId: 'owner1', activityTitle: 'Created by Lead AI (it decides these itself, as it was allowed to)' })
    expect(db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')).toMatchObject({ lead_id: 'l-new' })
  })
})

describe('Undo', () => {
  async function decidedAssign() {
    ruleOn('assign')
    // cv1 nobody had (the hand-over gives it to Ravi); cv3 was already Ravi's before: Undo must leave that one.
    db.conversation.rows.push({ id: 'cv1', account_id: 'acc', contact_id: 'ct1', assigned_agent_id: null }, { id: 'cv3', account_id: 'acc', contact_id: 'ct1', assigned_agent_id: 'ravi' })
    await raiseAssign()
    db.conversation.rows[0].assigned_agent_id = 'ravi'
    db.lead.rows[0].assigned_to = 'ravi'
    return db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
  }
  it('puts the lead back in the pool and stops deciding alone at once', async () => {
    const notice = await decidedAssign()
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.message).toContain('back in the pool')
    expect(db.lead.rows[0].assigned_to).toBeNull()
    expect(db.conversation.rows.map((c) => c.assigned_agent_id)).toEqual([null, 'ravi'])
    // Someone pressing the old question now is told the AI decided it.
    const assignRow = db.leadAgentDecision.rows.find((x) => x.kind === 'assign')!
    expect(await core.answer({ accountId: 'acc', decisionId: assignRow.id as string, option: RAVI, actor: owner })).toMatchObject({ ok: false, message: 'Already decided by Lead AI.' })
    expect(h.assigned[0]).toMatchObject({ previousUserId: 'ravi', newUserId: null, actorUserId: 'owner1' })
    expect(db.leadAgentAutoRule.rows[0]).toMatchObject({ status: 'stopped', changed_by: 'owner1' })
    expect(db.leadActivity.rows.some((a) => a.title === 'Back in the pool')).toBe(true)
  })
  it('the lead changed hands since: left as it is, still stopped', async () => {
    const notice = await decidedAssign()
    db.lead.rows[0].assigned_to = 'sara'
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r.ok && r.message).toContain('changed hands')
    expect(db.lead.rows[0].assigned_to).toBe('sara')
    expect(db.leadAgentAutoRule.rows[0].status).toBe('stopped')
  })
  it('a moved waiting lead goes back to its owner', async () => {
    ruleOn('assign')
    const row = decisionRow({ kind: 'stuck_lead', lead_id: 'l1', question: assignQ(), recommendation: { user_id: 'ravi', owner_id: 'anu' }, dedupe_key: 'stuck:l1' })
    db.leadAgentDecision.rows.push(row)
    expect(await decideIfLearned(row as never, now)).toBe(true)
    const notice = db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
    expect(notice.recommendation).toMatchObject({ owner_id: 'anu', to_user: 'ravi' })
    vi.mocked(reassignLead).mockClear()
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r.ok && r.message).toContain('went back to Anu')
    expect(vi.mocked(reassignLead).mock.calls[0][0]).toMatchObject({ fromUserId: 'ravi', toUserId: 'anu', decidedBy: 'owner1' })
  })
  it('a lead it made: closed as not a lead while nobody worked it (never deleted)', async () => {
    ruleOn('make_lead')
    db.lead.rows.push({ id: 'l-new', account_id: 'acc', assigned_to: null, contact_id: 'ct1', status: 'new', converted_at: null })
    const row = decisionRow({ kind: 'make_lead', question: makeQ(), contact_id: 'ct1', dedupe_key: 'make_lead:cv9' })
    db.leadAgentDecision.rows.push(row)
    await decideIfLearned(row as never, now)
    const notice = db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r.ok && r.message).toContain('closed as not a lead')
    expect(db.lead.rows.find((l) => l.id === 'l-new')).toMatchObject({ status: 'closed', ai_verdict: 'not_enquiry' })
    expect(db.lead.rows).toHaveLength(2)
  })
  it('a lead it made that someone already took stays open', async () => {
    ruleOn('make_lead')
    db.lead.rows.push({ id: 'l-new', account_id: 'acc', assigned_to: 'ravi', contact_id: 'ct1', status: 'new', converted_at: null })
    const row = decisionRow({ kind: 'make_lead', question: makeQ(), contact_id: 'ct1', dedupe_key: 'make_lead:cv8' })
    db.leadAgentDecision.rows.push(row)
    await decideIfLearned(row as never, now)
    const notice = db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r.ok && r.message).toContain('left open')
    expect(db.lead.rows.find((l) => l.id === 'l-new')!.status).toBe('new')
  })
  it('Ask <owner> to call: the call follow-up is taken off (marked skipped)', async () => {
    ruleOn('big_lead')
    db.lead.rows[0].assigned_to = 'anu'
    const row = decisionRow({
      kind: 'big_lead', lead_id: 'l1', recommendation: { owner_id: 'anu' }, dedupe_key: 'bigcall:l1:d',
      question: { headline: 'Anu is writing now', fields: [{ label: 'Lead', value: 'Anu' }], options: [{ key: 'call_owner', label: 'Ask Anu to call', recommended: true }, { key: 'call_me', label: 'I’ll call' }] },
    })
    db.leadAgentDecision.rows.push(row)
    expect(await decideIfLearned(row as never, now)).toBe(true)
    expect(db.followUp.rows).toHaveLength(1)
    db.followUp.rows[0].status = 'pending' // the database default
    const notice = db.leadAgentDecision.rows.find((x) => x.kind === 'auto_done')!
    expect((notice.question as { headline: string }).headline).toBe('I decided: Asked Anu to call Anu')
    const r = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: owner })
    expect(r.ok).toBe(true)
    expect(db.followUp.rows[0].status).toBe('skipped')
  })
  it('OK keeps it; only owners and admins; unanswered = stays', async () => {
    const notice = await decidedAssign()
    const sup = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_undo', actor: { userId: 'sup1', firstName: 'Sam', via: 'app' } })
    expect(sup).toMatchObject({ ok: false, code: 'not_allowed' })
    const okay = await core.answer({ accountId: 'acc', decisionId: notice.id as string, option: 'auto_ok', actor: owner })
    expect(okay.ok).toBe(true)
    expect(db.lead.rows[0].assigned_to).toBe('ravi')
    expect(db.leadAgentAutoRule.rows[0].status).toBe('on')
  })
})

describe('buttons and the report', () => {
  it('the new buttons have their own fixed codes, appended after the old ones', () => {
    expect(optionCode('auto_yes', [])).toBe(116)
    expect(optionCode('auto_no', [])).toBe(117)
    expect(optionCode('auto_ok', [])).toBe(118)
    expect(optionCode('auto_undo', [])).toBe(119)
    expect(optionCode('call_me', [])).toBe(115)
  })
  it('the report counts its own answers apart and leaves the learning questions out', () => {
    const base: DecisionReportRow = { kind: 'assign', status: 'answered', created_at: now, notified_at: now, decided_at: now, decided_by: 'owner1', decided_via: 'telegram', option: RAVI, picked_user: 'ravi', rec_user: 'ravi', rec_verdict: null, closed_note: null }
    const r = summariseDecisions([
      base,
      { ...base, decided_via: 'auto' },
      { ...base, decided_via: 'auto' },
      { ...base, kind: 'auto_rule', option: 'auto_yes' },
      { ...base, kind: 'auto_done', option: 'auto_ok' },
    ], new Map([['owner1', 'Jithul R']]))
    expect(r.learned).toBe(2)
    expect(r).toMatchObject({ asked: 1, answered: 1, followed: { took: 1, of: 1 } })
    expect(r.byPerson[0]).toMatchObject({ answered: 1 })
  })
})

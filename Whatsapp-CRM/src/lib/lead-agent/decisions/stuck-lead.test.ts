import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 5: a good lead whose owner has left the customer waiting — the owner is asked "move it?".
const h = vi.hoisted(() => ({ reach: 1, recorded: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('./delivery', () => ({ deliverAsks: () => Promise.resolve(h.reach), markDecided: () => Promise.resolve(), loadDelivery: () => Promise.resolve(null) }))
vi.mock('./handover', () => ({ handOverLead: vi.fn(() => Promise.resolve({ assigned: true, name: 'Ravi', customerMessaged: true, note: 'Assigned to Ravi.' })) }))
vi.mock('./recommend', () => ({
  recommendAssignees: () => Promise.resolve({
    ranked: [{ userId: 'owner-anu', available: true, why: 'online' }, { userId: 'ravi', available: true, why: 'online, 2 leads' }],
    options: [
      { key: 'agent:owner-anu', label: 'Anu · 9 leads', recommended: true },
      { key: 'agent:ravi', label: 'Ravi · 2 leads' },
      { key: 'pool', label: 'Leave in pool' },
    ],
  }),
}))
vi.mock('../routing', () => ({ isAssignableMember: () => Promise.resolve(true) }))
vi.mock('@/lib/agents/assign', () => ({ recordAssignment: (a: Record<string, unknown>) => { h.recorded.push(a); return Promise.resolve() } }))

import { db, resetDb } from './testkit'
import { raiseStuckLead, MAX_STUCK_ASKS_PER_DAY } from './raise'
import { core } from './core'
import { handOverLead } from './handover'
import { DECISION_DEFAULTS } from './settings'
import { staleReason } from './sweep'

const settings = { ...DECISION_DEFAULTS, enabled: true }
const stuck = (id: string, day = '2026-12-26') => raiseStuckLead({
  accountId: 'acc', lead: { id, contact_id: 'ct1', source: 'whatsapp' }, ownerId: 'owner-anu', ownerName: 'Anu',
  customerName: 'Meera', waitingHours: 6, score: 82, conversationId: 'cv1', dayKey: day, settings, now: new Date(),
})
const owner = { userId: 'owner1', firstName: 'Jithul', via: 'telegram' as const }

beforeEach(() => { resetDb(); h.reach = 1; h.recorded = []; vi.mocked(handOverLead).mockClear() })

describe('step 5: asking the owner about a lead stuck with its owner', () => {
  it('offers the other people (never the current owner, never the pool), "Leave with <owner>" and Later', async () => {
    expect(await stuck('l1')).toBe('asked')
    const row = db.leadAgentDecision.rows[0]
    expect(row.kind).toBe('stuck_lead')
    const keys = (row.question as { options: Array<{ key: string; label: string }> }).options.map((o) => o.key)
    expect(keys).toContain('agent:ravi')
    expect(keys).not.toContain('agent:owner-anu')
    expect(keys).not.toContain('pool')
    expect(keys).toContain('not_now')
    expect(keys).toContain('snooze_30')
    const leave = (row.question as { options: Array<{ key: string; label: string }> }).options.find((o) => o.key === 'not_now')!
    expect(leave.label).toBe('Leave with Anu')
    // The recommendation is somebody else, not the person who left it waiting.
    expect((row.recommendation as { user_id: string }).user_id).toBe('ravi')
  })
  it('once per lead per day, and at most three a day for the whole workspace', async () => {
    expect(await stuck('l1')).toBe('asked')
    expect(await stuck('l1')).toBe('open')
    expect(await stuck('l2')).toBe('asked')
    expect(await stuck('l3')).toBe('asked')
    expect(MAX_STUCK_ASKS_PER_DAY).toBe(3)
    expect(await stuck('l4')).toBe('capped')
    expect(db.leadAgentDecision.rows).toHaveLength(3)
  })
  it('choosing someone moves the lead from its current owner (the customer is not messaged by a hand-over)', async () => {
    db.profile.reset([{ account_id: 'acc', user_id: 'owner1', account_role: 'owner' }])
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'owner-anu', contact_id: 'ct1', source: 'whatsapp' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:ravi', actor: owner })
    expect(r).toMatchObject({ ok: true })
    expect(db.lead.rows[0].assigned_to).toBe('ravi')
    expect(h.recorded[0]).toMatchObject({ previousUserId: 'owner-anu', newUserId: 'ravi' })
    expect(handOverLead).not.toHaveBeenCalled()
  })
  it('"Leave with <owner>" gives the owner a follow-up to reply to the customer, not the "AI could not answer" one', async () => {
    db.profile.reset([{ account_id: 'acc', user_id: 'owner1', account_role: 'owner' }])
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'owner-anu', contact_id: 'ct1', source: 'whatsapp' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_now', actor: owner })).toMatchObject({ ok: true })
    expect(db.lead.rows[0].assigned_to).toBe('owner-anu')
    expect(db.followUp.rows).toHaveLength(1)
    expect(db.followUp.rows[0]).toMatchObject({ assigned_to: 'owner-anu', lead_id: 'l1' })
    expect(String(db.followUp.rows[0].title)).toMatch(/waiting/i)
    expect(String(db.followUp.rows[0].title)).not.toMatch(/could not/i)
  })
})

describe('review fixes 2026-12-27', () => {
  it('once a person answered about a lead, it is not asked again for a week', async () => {
    db.leadAgentDecision.reset([{ id: 'old', account_id: 'acc', kind: 'stuck_lead', lead_id: 'l1', status: 'answered', decided_via: 'telegram', dedupe_key: 'stuck:l1:2026-12-25', created_at: new Date(Date.now() - 2 * 24 * 3_600_000), decided_at: new Date(Date.now() - 2 * 24 * 3_600_000) }])
    expect(await stuck('l1')).toBe('open')
    expect(db.leadAgentDecision.rows).toHaveLength(1)
  })
  it('a long first name does not get cut mid-word on the button', async () => {
    await raiseStuckLead({
      accountId: 'acc', lead: { id: 'l9', contact_id: 'ct1', source: 'whatsapp' }, ownerId: 'owner-anu', ownerName: 'Venkatasubramanian',
      customerName: 'Meera', waitingHours: 6, score: 82, conversationId: 'cv1', dayKey: '2026-12-27', settings, now: new Date(),
    })
    const opts = (db.leadAgentDecision.rows[0].question as { options: Array<{ key: string; label: string }> }).options
    expect(opts.find((o) => o.key === 'not_now')!.label).toBe('Leave as it is')
  })
  it('the question remembers whose lead it was, and closes itself when the lead changed hands', async () => {
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'someone-else', contact_id: 'ct1', source: 'whatsapp', status: 'new' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    expect((row.recommendation as { owner_id: string }).owner_id).toBe('owner-anu')
    const reasons = await staleReason('acc', [{ ...row, conversation_id: null } as never])
    expect(reasons.get(row.id as string)).toBe('The lead changed hands.')
  })
})

describe('security review fixes 2026-12-27', () => {
  it('if the lead was moved to someone else meanwhile, choosing a colleague changes nothing and no hand-over runs', async () => {
    db.profile.reset([{ account_id: 'acc', user_id: 'owner1', account_role: 'owner' }])
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'owner-anu', contact_id: 'ct1', source: 'whatsapp' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    db.lead.rows[0].assigned_to = 'meera'
    const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:ravi', actor: owner })
    expect(r).toMatchObject({ ok: false })
    expect(db.lead.rows[0].assigned_to).toBe('meera')
    expect(handOverLead).not.toHaveBeenCalled()
  })
  it('a lead back in the pool is not handed over by this question either', async () => {
    db.profile.reset([{ account_id: 'acc', user_id: 'owner1', account_role: 'owner' }])
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'owner-anu', contact_id: 'ct1', source: 'whatsapp' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    db.lead.rows[0].assigned_to = null
    expect(await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'agent:ravi', actor: owner })).toMatchObject({ ok: false })
    expect(handOverLead).not.toHaveBeenCalled()
    expect(db.lead.rows[0].assigned_to).toBeNull()
  })
})

describe('second review fixes 2026-12-27', () => {
  it('"Leave with <owner>" after the lead changed hands changes nothing and makes no follow-up for the new owner', async () => {
    db.profile.reset([{ account_id: 'acc', user_id: 'owner1', account_role: 'owner' }])
    db.lead.reset([{ id: 'l1', account_id: 'acc', user_id: 'owner1', assigned_to: 'owner-anu', contact_id: 'ct1', source: 'whatsapp' }])
    await stuck('l1')
    const row = db.leadAgentDecision.rows[0]
    db.lead.rows[0].assigned_to = 'meera'
    const r = await core.answer({ accountId: 'acc', decisionId: row.id as string, option: 'not_now', actor: owner })
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/changed hands/i) })
    expect(db.followUp.rows).toHaveLength(0)
  })
  it('the week\'s hold counts from when it was answered, not from when it was asked', async () => {
    db.leadAgentDecision.reset([{ id: 'old', account_id: 'acc', kind: 'stuck_lead', lead_id: 'l1', status: 'answered', decided_via: 'telegram', dedupe_key: 'stuck:l1:2026-12-10',
      created_at: new Date(Date.now() - 10 * 24 * 3_600_000), decided_at: new Date(Date.now() - 2 * 24 * 3_600_000) }])
    expect(await stuck('l1')).toBe('open')
  })
})

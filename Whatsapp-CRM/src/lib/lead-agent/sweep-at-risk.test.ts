import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 5 in the sweep: money at risk in the morning summary, the summary in the bell,
// and "move it to someone else?" only when asking is switched on.
const h = vi.hoisted(() => ({
  open: true,
  mode: 'assist',
  decisionsOn: true,
  askAssign: true,
  telegram: [] as string[],
  bell: [] as Array<Record<string, unknown>>,
  raised: [] as Array<Record<string, unknown>>,
  riskFails: false,
  many: false,
  held: new Set<string>(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: () => Promise.resolve([]), count: () => Promise.resolve(0) },
    leadSettings: { findUnique: () => Promise.resolve({ sla_warn_hours: 24 }) },
    account: { findUnique: () => Promise.resolve({ default_currency: 'INR' }) },
    leadAgentAction: { count: () => Promise.resolve(0) },
    followUp: { count: () => Promise.resolve(0) },
    profile: { findMany: (a: { where: { user_id?: unknown } }) => Promise.resolve(a.where.user_id ? [{ user_id: 'anu', full_name: 'Anu Raj' }] : [{ user_id: 'boss' }]) },
    $executeRaw: () => Promise.resolve(1),
  },
}))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: (_n: string, fn: () => unknown) => fn() }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: h.open, hours: null, back: null }) }))
vi.mock('./store', async () => {
  const { DECISION_DEFAULTS } = await vi.importActual<typeof import('./decisions/settings')>('./decisions/settings')
  return {
    getAgentSettings: () => Promise.resolve({ mode: h.mode, dailyCap: 50, template: null, templateLanguage: null, decisions: { ...DECISION_DEFAULTS, enabled: h.decisionsOn, askAssignWhenUnsure: h.askAssign } }),
    claimAction: () => Promise.resolve('claim-id'),
  }
})
vi.mock('./deps', () => ({ LEAD_SELECT: {}, gatherFacts: vi.fn(), buildDeps: vi.fn() }))
vi.mock('./run', () => ({ runLead: vi.fn() }))
vi.mock('@/lib/leads/lead-points-store', () => ({ refreshAccountPoints: () => Promise.resolve({ warned: 0 }) }))
vi.mock('@/lib/leads/promise-reminders', () => ({ remindOverdueFollowUps: () => Promise.resolve({ reminded: 0, escalated: 0 }) }))
vi.mock('@/lib/leads/promise-words-store', () => ({ scanCustomerPromises: () => Promise.resolve({ made: 0, suggested: 0 }), scanStaffPromises: () => Promise.resolve({ made: 0, suggested: 0 }) }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => Promise.resolve() }))
vi.mock('@/lib/ai/staff-telegram', () => ({ sendTelegramAdminNotice: (_a: string, text: string) => { h.telegram.push(text); return Promise.resolve() } }))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: (a: Record<string, unknown>) => { h.bell.push(a); return Promise.resolve({ stored: true, telegram: 'skipped' }) } }))
vi.mock('./decisions/raise', () => ({
  MAX_STUCK_ASKS_PER_DAY: 3,
  raiseStuckLead: (a: Record<string, unknown>) => { h.raised.push(a); return Promise.resolve(h.held.has((a.lead as { id: string }).id) ? 'open' : 'asked') },
}))
vi.mock('./at-risk', async () => {
  const real = await vi.importActual<typeof import('./at-risk')>('./at-risk')
  return {
    ...real,
    loadAtRiskRows: (_a: string, now: Date) => h.riskFails ? Promise.reject(new Error('relation "deals" does not exist')) : Promise.resolve((h.many ? ['l1', 'l2', 'l3', 'l4', 'l5'] : ['l1']).map((id, i) => ({
      id, title: 'Enquiry', contact_name: 'Meera Nair', contact_id: 'ct1', source: 'whatsapp', conversation_id: 'cv1',
      score: 'warm', score_points: 82 - i, assigned_to: 'anu', updated_at: new Date(now.getTime() - 3_600_000),
      last_customer_at: new Date(now.getTime() - 6 * 3_600_000), last_reply_at: null, overdue: 0, deals: [{ id: `d${i}`, currency: 'INR', value: 40000 }],
    }))),
  }
})

import { sweepAccount } from './sweep'

// 11:00 in Asia/Kolkata, after the 9:00 summary time. Each test a new day/time so the in-memory scan clock does not hold it back.
let n = 0
const at = () => new Date(Date.UTC(2026, 11, 6 + n++, 5, 30))

beforeEach(() => { h.open = true; h.mode = 'assist'; h.decisionsOn = true; h.askAssign = true; h.telegram = []; h.bell = []; h.raised = []; h.riskFails = false; h.many = false; h.held = new Set() })

describe('step 5: the morning summary', () => {
  it('names the money at risk and the lead, on Telegram and in the bell (bell only: no second Telegram or push)', async () => {
    await sweepAccount('acc', at())
    expect(h.telegram.at(-1)).toContain('Money at risk: ₹40,000 in 1 good lead')
    expect(h.telegram.at(-1)).toContain('• Meera, score 82: customer waiting 6 h · ₹40,000')
    const bell = h.bell.find((b) => b.title === 'Leads: morning summary')!
    expect(bell).toMatchObject({ userId: 'boss', kind: 'reminder', link: '/leads', skipTelegram: true, skipPush: true })
    expect(String(bell.dedupeKey)).toMatch(/^lead-brief:/)
  })
  it('if the money part fails, the summary still goes with its counts', async () => {
    h.riskFails = true
    await sweepAccount('acc', at())
    expect(h.telegram.at(-1)).toContain('without an owner')
    expect(h.telegram.at(-1)).not.toContain('Money at risk')
  })
})

describe('step 5: "move it to someone else?"', () => {
  it('asks about a lead its owner left waiting 4 h+, with the owner\'s first name', async () => {
    await sweepAccount('acc', at())
    expect(h.raised).toHaveLength(1)
    expect(h.raised[0]).toMatchObject({ ownerId: 'anu', ownerName: 'Anu', customerName: 'Meera', waitingHours: 6, score: 82, conversationId: 'cv1' })
  })
  it('never when asking is switched off (or its "who gets a lead" switch), in Suggest, or outside team hours', async () => {
    h.decisionsOn = false
    await sweepAccount('acc', at())
    h.decisionsOn = true; h.askAssign = false
    await sweepAccount('acc', at())
    h.askAssign = true
    h.decisionsOn = true; h.mode = 'suggest'
    await sweepAccount('acc', at())
    h.mode = 'assist'; h.open = false
    await sweepAccount('acc', at())
    expect(h.raised).toEqual([])
  })
  it('leads already decided this week do not use up the three questions: the next ones are still asked', async () => {
    h.many = true
    h.held = new Set(['l1', 'l2', 'l3'])
    await sweepAccount('acc3', at())
    const asked = h.raised.map((a) => (a.lead as { id: string }).id)
    expect(asked).toEqual(['l1', 'l2', 'l3', 'l4', 'l5'])
  })
  it('stops after three questions are asked', async () => {
    h.many = true
    await sweepAccount('acc4', at())
    expect(h.raised).toHaveLength(3)
  })
  it('looks at most every 30 minutes', async () => {
    const t = at()
    await sweepAccount('acc2', t)
    await sweepAccount('acc2', new Date(t.getTime() + 10 * 60_000))
    expect(h.raised).toHaveLength(1)
  })
})

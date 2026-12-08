/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Step 1c review: the Lead AI agent's own alerts go through notifyMember.
 *  A2  assigning gives a key per assignment event (the same lead given to the same agent twice alerts twice);
 *  "Lead needs attention" is stored in the bell and sent on Telegram, not only pushed.
 */
const h = vi.hoisted(() => ({ notified: [] as any[], pushes: 0, eventNo: 0 }))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon' }) },
    profile: { findMany: () => Promise.resolve([{ user_id: 'boss1' }]) },
    $executeRaw: () => Promise.resolve(1),
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('@/lib/ai/accuracy-rules', () => ({ accuracyPromptBlock: () => '', accuracyRulesFor: () => Promise.resolve({}) }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: false }) }))
vi.mock('@/lib/ai/lead-summary', () => ({ buildSummaryTranscript: () => ({ used: 1, text: 't' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({ generateAiReplyWithFallback: () => Promise.resolve({ reply: '{}', usage: {} }) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => Promise.resolve() }))
vi.mock('@/lib/agents/assign', () => ({
  chooseAssignee: () => Promise.resolve({ userId: 'u9', name: 'Ravi', reason: 'next' }),
  recordAssignment: () => Promise.resolve(`evt-${++h.eventNo}`),
}))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: () => Promise.resolve(true) }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => { h.pushes += 1; return Promise.resolve() } }))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve({ stored: true, telegram: 'sent' }) },
}))

import { buildDeps } from './deps'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Website enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'website', notes: null,
}
const chat = { conversationId: 'cv1', customerMessages: 1, lastSender: 'agent' as const, lastAt: null, lastCustomerAt: null, humanActiveRecently: false, rows: [] }
const settings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en', assignMethod: 'round_robin', assignUserId: null }
const build = () => buildDeps({ lead, settings, mode: 'autopilot', now: new Date('2026-12-06T10:00:00Z'), tz: 'Asia/Kolkata', chat } as never)

beforeEach(() => { h.notified = []; h.pushes = 0; h.eventNo = 0 })

describe('A2: the agent assigning a lead', () => {
  it('alerts once per assignment, not once per lead', async () => {
    await (await build()).assign()
    await (await build()).assign()
    expect(h.notified).toHaveLength(2)
    expect(h.notified.map((n) => n.dedupeKey)).toEqual(['lead_assigned:l1:evt-1', 'lead_assigned:l1:evt-2'])
  })
})

describe('"Lead needs attention"', () => {
  it('the owner is told through notifyMember (bell + Telegram + push), with a link to the lead', async () => {
    await (await build()).nudge({ topic: 'cold', text: 'going cold' })
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toMatchObject({
      accountId: 'acc', userId: 'owner1', kind: 'lead_ai_decision', title: 'Lead needs attention', link: '/leads/l1', leadId: 'l1',
    })
    expect(h.notified[0].body).toContain('going cold')
    expect(h.pushes).toBe(0) // notifyMember does the push
  })

  it('an overdue lead also tells the owners, admins and supervisors, each once a day', async () => {
    await (await build()).nudge({ topic: 'sla', text: 'untouched' })
    await (await build()).nudge({ topic: 'sla', text: 'untouched' })
    const keys = h.notified.map((n) => `${n.userId}:${n.dedupeKey}`)
    expect(new Set(h.notified.map((n) => n.userId))).toEqual(new Set(['owner1', 'boss1']))
    // the same person, the same lead, the same topic, the same business day: one key, so one alert
    expect(keys[0]).toBe(keys[2])
    expect(h.notified[0].dedupeKey).toBe('lead_attention:l1:sla:2026-12-06')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 6d: the customer's own clock and the business's festival days, wired into the agent.
const h = vi.hoisted(() => ({
  phone: '+919876543210' as string | null,
  contactWheres: [] as Array<Record<string, unknown>>,
  followUps: [] as Array<Record<string, unknown>>,
  festival: {} as Record<string, string>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: (a: { where: Record<string, unknown> }) => {
        h.contactWheres.push(a.where)
        return Promise.resolve({ name: 'Anu Menon', phone: h.phone, opt_in_status: 'opted_in', email: null })
      },
    },
    contactTag: { count: () => Promise.resolve(0) },
    messageTemplate: { findFirst: () => Promise.resolve({ body_text: 'Hi {{1}}' }), count: () => Promise.resolve(1) },
    leadAgentAction: { findMany: () => Promise.resolve([]), findFirst: () => Promise.resolve(null), updateMany: () => Promise.resolve({ count: 1 }) },
    broadcastRecipient: { findMany: () => Promise.resolve([]) },
    followUp: { create: (a: { data: Record<string, unknown> }) => { h.followUps.push(a.data); return Promise.resolve({ id: 'f1' }) } },
    $executeRaw: () => Promise.resolve(1),
  },
}))
vi.mock('./reply-hour', async (orig) => ({
  ...(await orig<typeof import('./reply-hour')>()),
  loadUsualHour: () => Promise.resolve(null),
  loadTeamRotas: () => Promise.resolve([]),
}))
vi.mock('./customer-clock', async (orig) => ({
  ...(await orig<typeof import('./customer-clock')>()),
  loadFestivalCheck: () => Promise.resolve((d: string | null) => (d ? h.festival[d] ?? null : null)),
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('@/lib/ai/accuracy-rules', () => ({ accuracyPromptBlock: () => '', accuracyRulesFor: () => Promise.resolve({}) }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: false }) }))
vi.mock('@/lib/ai/lead-summary', () => ({ buildSummaryTranscript: () => ({ used: 1, text: 't' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({ generateAiReplyWithFallback: () => Promise.resolve({ reply: '{}', usage: {} }) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => Promise.resolve() }))
vi.mock('@/lib/agents/assign', () => ({ chooseAssignee: () => Promise.resolve(null), recordAssignment: () => Promise.resolve() }))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: () => Promise.resolve(true) }))
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: () => Promise.resolve({}), engineSendTemplate: () => Promise.resolve({}) }))

import { buildDeps } from './deps'
import { checkAutoSend } from './limits'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Website enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'website', notes: null,
}
// 10:00 UTC = 15:30 in Kolkata, 14:00 in Dubai.
const NOW = new Date('2026-12-06T10:00:00Z')
const chat = { conversationId: 'cv1', customerMessages: 3, lastSender: 'agent' as const, lastAt: null, lastCustomerAt: new Date('2026-12-06T05:00:00Z'), humanActiveRecently: false, rows: [] }
const settings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }
const build = (over: Record<string, unknown> = {}) =>
  buildDeps({ lead, settings, mode: 'autopilot', now: NOW, tz: 'Asia/Kolkata', chat, ...over } as never)

beforeEach(() => { h.phone = '+919876543210'; h.contactWheres = []; h.followUps = []; h.festival = {} })

describe('follow-up time with the customer abroad', () => {
  it('no usual hour: their evening tomorrow, said in the note; the contact is read inside the account', async () => {
    h.phone = '+971501234567'
    await (await build()).createFollowUp({ title: 'Call back', note: 'n' })
    // 18:00 in Dubai = 14:00 UTC = 19:30 in Kolkata, inside daytime.
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-07T14:00:00Z'), note: 'n Their evening in UAE.' })
    expect(h.contactWheres).toContainEqual({ id: 'ct1', account_id: 'acc' })
  })
  it('a customer in India: tomorrow 10:30 as before', async () => {
    await (await build()).createFollowUp({ title: 'Call back', note: 'n' })
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-07T05:00:00Z'), note: 'n' })
  })
  it('their evening would be outside the team\'s day (UK, 18:00 there = 23:30 here): the first team time that is day for them too', async () => {
    h.phone = '+447700900123'
    await (await build()).createFollowUp({ title: 'Call back', note: 'n' })
    // 10:30 here would be 05:00 in the UK. 13:30 here = 08:00 there.
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-07T08:00:00Z'), note: 'n Their daytime in UK.' })
  })
  it('moved past a festival, still day for them', async () => {
    h.phone = '+447700900123'
    h.festival = { '2026-12-07': 'Onam' }
    await (await build()).createFollowUp({ title: 'Call back', note: 'n' })
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-08T08:00:00Z'), note: 'n Moved past Onam. Their daytime in UK.' })
  })
})

describe('festival days', () => {
  it('a follow-up landing on a festival day that is on moves to the next day, said in the note', async () => {
    h.festival = { '2026-12-07': 'Onam' }
    await (await build()).createFollowUp({ title: 'Call back', note: 'n' })
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-08T05:00:00Z'), note: 'n Moved past Onam.' })
  })
  it('today a festival day: Autopilot sends no sales follow-up', async () => {
    h.festival = { '2026-12-06': 'Onam' }
    const f = await (await build()).sendFacts('text')
    expect(f.festivalToday).toBe('Onam')
    expect(checkAutoSend({ ...f, mode: 'autopilot' })).toMatchObject({ allow: false, code: 'festival' })
  })
})

describe('their night', () => {
  it('23:00 in Dubai: held for their morning; 14:00 in Dubai: no hold', async () => {
    h.phone = '+971501234567'
    const night = await (await build({ now: new Date('2026-12-06T19:00:00Z') })).sendFacts('text')
    expect(night.customerNight).toBe('UAE')
    expect(checkAutoSend({ ...night, mode: 'autopilot' })).toMatchObject({ allow: false, code: 'customer_night' })
    const day = await (await build()).sendFacts('text')
    expect(day.customerNight).toBeNull()
  })
  it('a draft held for their night is picked up again later', async () => {
    const { prisma } = await import('@/lib/db')
    const spy = vi.spyOn(prisma.leadAgentAction, 'findFirst').mockResolvedValueOnce({ id: 'd1', payload: { text: 'Hi', held: 'customer_night' } } as never)
    expect(await (await build()).heldDraft()).toMatchObject({ id: 'd1' })
    spy.mockRestore()
  })
})

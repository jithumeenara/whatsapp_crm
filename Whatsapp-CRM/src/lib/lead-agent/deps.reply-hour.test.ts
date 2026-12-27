import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  contactName: 'Anu Menon' as string | null,
  templateBody: 'Hi {{1}}, we are still here to help.' as string | null,
  raw: [] as Array<{ sql: string; values: unknown[] }>,
  claimArgs: [] as Array<Record<string, unknown>>,
  textArgs: [] as Array<Record<string, unknown>>,
  tplArgs: [] as Array<Record<string, unknown>>,
  leadUpdateMany: vi.fn(),
  draftWheres: [] as Array<Record<string, unknown>>,
  draftRow: null as { id: string; payload: unknown } | null,
  followUps: [] as Array<Record<string, unknown>>,
  usual: null as { hour: number; share: number; samples: number } | null,
  usualArgs: [] as unknown[],
  updates: [] as Array<Record<string, unknown>>,
  updateCount: 1,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve(h.contactName === null ? null : { name: h.contactName }) },
    messageTemplate: { findFirst: () => Promise.resolve(h.templateBody === null ? null : { body_text: h.templateBody }) },
    lead: { updateMany: (a: unknown) => h.leadUpdateMany(a) },
    leadAgentAction: {
      updateMany: (a: Record<string, unknown>) => { h.updates.push(a); return Promise.resolve({ count: h.updateCount }) },
      findFirst: (a: { where: Record<string, unknown> }) => { h.draftWheres.push(a.where); return Promise.resolve(h.draftRow) },
    },
    followUp: { create: (a: { data: Record<string, unknown> }) => { h.followUps.push(a.data); return Promise.resolve({ id: 'f1' }) } },
    $executeRaw: (q: { strings?: string[]; sql?: string; values: unknown[] }) => {
      h.raw.push({ sql: (q.strings ?? [q.sql ?? '']).join('?'), values: q.values })
      return Promise.resolve(1)
    },
  },
}))
vi.mock('./reply-hour', async (orig) => ({
  ...(await orig<typeof import('./reply-hour')>()),
  loadUsualHour: (...a: unknown[]) => { h.usualArgs.push(a); return Promise.resolve(h.usual) },
  loadTeamRotas: () => Promise.resolve([]),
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
  recordAssignment: () => Promise.resolve(),
}))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: (a: Record<string, unknown>) => { h.claimArgs.push(a); return Promise.resolve(true) } }))
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: (a: Record<string, unknown>) => { h.textArgs.push(a); return Promise.resolve({}) },
  engineSendTemplate: (a: Record<string, unknown>) => { h.tplArgs.push(a); return Promise.resolve({}) },
}))

import { buildDeps } from './deps'

// Step 6e: the hour this customer usually writes, in the follow-up time and Autopilot's timing.
const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Website enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'website', notes: null,
}
// 10:00 UTC = 15:30 in Kolkata. The customer last wrote at 10:30 Kolkata today.
const NOW = new Date('2026-12-06T10:00:00Z')
const chat = { conversationId: 'cv1', customerMessages: 3, lastSender: 'agent' as const, lastAt: null, lastCustomerAt: new Date('2026-12-06T05:00:00Z'), humanActiveRecently: false, rows: [] }
const settings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }
const build = (over: Record<string, unknown> = {}) =>
  buildDeps({ lead, settings, mode: 'autopilot', now: NOW, tz: 'Asia/Kolkata', chat, ...over } as never)

beforeEach(() => { h.updates = []; h.updateCount = 1; h.followUps = []; h.usual = null; h.usualArgs = []; h.draftRow = null; h.draftWheres = [] })

describe('follow-up time', () => {
  it('tomorrow at the hour this customer usually writes, said in the note', async () => {
    h.usual = { hour: 19, share: 0.8, samples: 9 }
    const d = await build()
    await d.createFollowUp({ title: 'Call back', note: 'Asked about fees.' })
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-07T13:30:00Z'), note: 'Asked about fees. They usually write around 7 pm.' })
    expect(h.usualArgs[0]).toEqual(['acc', 'ct1', 'Asia/Kolkata', NOW])
  })
  it('no clear habit: tomorrow 10:30 as before; a hot lead: still in two hours', async () => {
    const d = await build()
    await d.createFollowUp({ title: 'Call back', note: 'n' })
    expect(h.followUps[0]).toMatchObject({ due_at: new Date('2026-12-07T05:00:00Z'), note: 'n' })
    h.usual = { hour: 19, share: 0.8, samples: 9 }
    const hot = await build({ lead: { ...lead, score: 'hot' } })
    await hot.createFollowUp({ title: 'Call back', note: 'n' })
    expect(h.followUps[1]).toMatchObject({ due_at: new Date(NOW.getTime() + 2 * 3_600_000), note: 'n' })
  })
})

describe('Autopilot waits for their hour', () => {
  it('their hour later today, inside the reply window: hold until then', async () => {
    h.usual = { hour: 19, share: 0.8, samples: 9 }
    const hold = await (await build()).customerHourHold!('text')
    expect(hold?.until).toEqual(new Date('2026-12-06T13:30:00Z'))
    expect(hold?.text).toMatch(/^Waiting until 7:00\spm, when this customer usually writes\.$/)
  })
  it('the 24-hour window would close first, or no habit: send now', async () => {
    h.usual = { hour: 19, share: 0.8, samples: 9 }
    const late = await build({ chat: { ...chat, lastCustomerAt: new Date('2026-12-05T13:00:00Z') } })
    expect(await late.customerHourHold!('text')).toBeNull()
    h.usual = null
    expect(await (await build()).customerHourHold!('text')).toBeNull()
  })
  it('on WhatsApp a quiet customer gets a template, and a template does not care about the 24-hour window: still held', async () => {
    h.usual = { hour: 19, share: 0.8, samples: 9 }
    const quiet = await build({ chat: { ...chat, lastCustomerAt: new Date('2026-12-03T05:00:00Z') } })
    expect(await quiet.customerHourHold!('text')).toBeNull()
    expect((await quiet.customerHourHold!('template'))?.until).toEqual(new Date('2026-12-06T13:30:00Z'))
  })
  it('holding is conditional: only a draft still waiting is marked; one a person just approved is left alone', async () => {
    const d = await build()
    expect(await d.holdDraft!('d1', 'Waiting.', { text: 'Hi', held: 'customer_hour' })).toBe(true)
    expect(h.updates[0]).toMatchObject({ where: { id: 'd1', account_id: 'acc', status: 'draft' }, data: { reason: 'Waiting.' } })
    h.updateCount = 0
    expect(await d.holdDraft!('d1', 'Waiting.', {})).toBe(false)
  })
  it('a draft held for their hour is picked up again on a later round', async () => {
    h.draftRow = { id: 'd1', payload: { text: 'Hi', kind: 'text', held: 'customer_hour' } }
    expect(await (await build()).heldDraft()).toMatchObject({ id: 'd1' })
    expect(h.draftWheres[0]).toMatchObject({ account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft' })
  })
})

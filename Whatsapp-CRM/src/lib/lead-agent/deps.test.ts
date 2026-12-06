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
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve(h.contactName === null ? null : { name: h.contactName }) },
    messageTemplate: { findFirst: () => Promise.resolve(h.templateBody === null ? null : { body_text: h.templateBody }) },
    lead: { updateMany: (a: unknown) => h.leadUpdateMany(a) },
    leadAgentAction: {
      updateMany: () => Promise.resolve({ count: 1 }),
      findFirst: (a: { where: Record<string, unknown> }) => { h.draftWheres.push(a.where); return Promise.resolve(h.draftRow) },
    },
    $executeRaw: (q: { strings?: string[]; sql?: string; values: unknown[] }) => {
      h.raw.push({ sql: (q.strings ?? [q.sql ?? '']).join('?'), values: q.values })
      return Promise.resolve(1)
    },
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
  recordAssignment: () => Promise.resolve(),
}))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: (a: Record<string, unknown>) => { h.claimArgs.push(a); return Promise.resolve(true) } }))
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: (a: Record<string, unknown>) => { h.textArgs.push(a); return Promise.resolve({}) },
  engineSendTemplate: (a: Record<string, unknown>) => { h.tplArgs.push(a); return Promise.resolve({}) },
}))

import { buildDeps, firstNameOf, NO_TEMPLATE_REASON } from './deps'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Website enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'website', notes: null,
}
const chat = { conversationId: 'cv1', customerMessages: 1, lastSender: 'agent' as const, lastAt: null, lastCustomerAt: null, humanActiveRecently: false, rows: [] }
const settings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }
const build = (over: Record<string, unknown> = {}) =>
  buildDeps({ lead, settings, mode: 'autopilot', now: new Date('2026-12-06T10:00:00Z'), tz: 'Asia/Kolkata', chat, ...over } as never)

beforeEach(() => {
  h.contactName = 'Anu Menon'; h.templateBody = 'Hi {{1}}, we are still here to help.'
  h.raw = []; h.claimArgs = []; h.textArgs = []; h.tplArgs = []; h.leadUpdateMany.mockReset(); h.draftWheres = []; h.draftRow = null
})

describe('first name', () => {
  it('is the first word of the contact name, never of the lead title', async () => {
    const d = await build()
    const t = await d.followUpTemplate()
    expect(t).toMatchObject({ ok: true, params: ['Anu'], text: 'Hi Anu, we are still here to help.' })
  })
  it('falls back to "there" when the contact has no usable name', async () => {
    h.contactName = null
    const d = await build()
    expect(await d.followUpTemplate()).toMatchObject({ ok: true, params: ['there'], text: 'Hi there, we are still here to help.' })
    h.contactName = '+91 98470 12345'
    expect(await (await build()).followUpTemplate()).toMatchObject({ params: ['there'] })
  })
  it('firstNameOf', () => {
    expect(firstNameOf('Website enquiry')).toBe('Website') // a title is why the caller must pass the contact's name
    expect(firstNameOf(null)).toBeNull()
    expect(firstNameOf('  ')).toBeNull()
  })
})

describe('follow-up template', () => {
  it('none chosen: the plain reason', async () => {
    const d = await build({ settings: { ...settings, template: null } })
    expect(await d.followUpTemplate()).toEqual({ ok: false, reason: NO_TEMPLATE_REASON })
  })
  it('not approved or more than one variable: a plain reason, nothing to send', async () => {
    h.templateBody = null
    expect(await (await build()).followUpTemplate()).toMatchObject({ ok: false })
    h.templateBody = 'Hi {{1}} {{2}}'
    expect(await (await build()).followUpTemplate()).toMatchObject({ ok: false })
  })
})

describe('who a message is sent as', () => {
  it('a human approval goes out as the approver', async () => {
    const d = await build({ actorUserId: 'approver' })
    await d.send('text', 'Hello')
    expect(h.textArgs[0]).toMatchObject({ userId: 'approver', accountId: 'acc' })
    await d.send('template', 'Hi Anu', { name: 'follow_up', params: ['Anu'], language: 'en' })
    expect(h.tplArgs[0]).toMatchObject({ userId: 'approver', templateName: 'follow_up', params: ['Anu'] })
  })
  it('Autopilot (no approver) goes out as the lead owner', async () => {
    await (await build()).send('text', 'Hello')
    expect(h.textArgs[0]).toMatchObject({ userId: 'owner1' })
  })
})

describe('agent writes do not make a lead look worked (updated_at)', () => {
  it('setScore is raw SQL scoped by id and account, and never touches updated_at', async () => {
    await (await build()).setScore('hot')
    expect(h.leadUpdateMany).not.toHaveBeenCalled()
    expect(h.raw).toHaveLength(1)
    expect(h.raw[0].sql).toMatch(/UPDATE leads SET score/)
    expect(h.raw[0].sql).toMatch(/id = .*AND account_id = /)
    expect(h.raw[0].sql).not.toMatch(/updated_at/)
    expect(h.raw[0].values).toEqual(['hot', 'l1', 'acc'])
  })
  it('the agent claims an unassigned lead without moving updated_at', async () => {
    await (await build()).assign()
    expect(h.claimArgs[0]).toMatchObject({ accountId: 'acc', leadId: 'l1', keepUpdatedAt: true })
  })
})

describe('held drafts and claiming', () => {
  it('finds only today\'s draft held for outside hours, scoped to the account', async () => {
    h.draftRow = { id: 'd1', payload: { text: 'Hi', held: 'outside_hours' } }
    expect(await (await build()).heldDraft()).toEqual({ id: 'd1', payload: { text: 'Hi', held: 'outside_hours' } })
    expect(h.draftWheres[0]).toMatchObject({ account_id: 'acc', lead_id: 'l1', status: 'draft', action: 'draft_message', day_key: '2026-12-06' })
    h.draftRow = { id: 'd2', payload: { text: 'Hi', held: 'daily_cap' } }
    expect(await (await build()).heldDraft()).toBeNull()
  })
})

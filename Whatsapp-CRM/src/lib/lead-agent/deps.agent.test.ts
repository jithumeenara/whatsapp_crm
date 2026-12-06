import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The business's profile in the assessment prompt, and the real alert sender behind RunDeps.alert. */
const h = vi.hoisted(() => ({
  profile: null as null | Record<string, unknown>,
  profileThrows: false,
  profileArgs: [] as unknown[][],
  prompts: [] as string[],
  aiThrows: false,
  over: false,
  open: true,
  alerts: [] as Array<Record<string, unknown>>,
  alertThrows: false,
  email: null as string | null,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', opt_in_status: 'opted_in', email: h.email }) },
    contactTag: { count: () => Promise.resolve(0) },
    leadAgentAction: { findMany: () => Promise.resolve([]) },
    messageTemplate: { count: () => Promise.resolve(0) },
    aiConfig: { findUnique: () => Promise.resolve({ temperature: 0.7, max_tokens: 900 }) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: h.open, hours: null, back: null }) }))
vi.mock('@/lib/ai/accuracy-rules', () => ({ accuracyPromptBlock: () => 'ACCURACY BLOCK', accuracyRulesFor: () => Promise.resolve({}) }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: h.over }) }))
vi.mock('@/lib/ai/lead-summary', () => ({ buildSummaryTranscript: () => ({ used: 1, text: 't' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({
  generateAiReplyWithFallback: (_c: unknown, system: string) => {
    h.prompts.push(system)
    if (h.aiThrows) return Promise.reject(new Error('provider 503 sk-secret'))
    return Promise.resolve({ reply: '{"score":"warm","reason":"asked","language":"English","draft":""}', usage: {}, usedProvider: 'x', usedModel: 'm' })
  },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => Promise.resolve() }))
vi.mock('@/lib/agents/assign', () => ({ chooseAssignee: () => Promise.resolve({ userId: null }), recordAssignment: () => Promise.resolve() }))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: () => Promise.resolve(true) }))
vi.mock('@/lib/ai-agents/profile-store', () => ({
  loadProfile: (...a: unknown[]) => { h.profileArgs.push(a); return h.profileThrows ? Promise.reject(new Error('relation does not exist')) : Promise.resolve(h.profile) },
}))
vi.mock('@/lib/ai-agents/alerts', () => ({
  sendAgentAlert: (a: Record<string, unknown>) => { h.alerts.push(a); return h.alertThrows ? Promise.reject(new Error('boom')) : Promise.resolve({ telegram: 1, whatsapp: 0, skipped: null, notes: [] }) },
}))

import { buildDeps } from './deps'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'website', notes: null,
}
const lastCustomerAt = new Date('2026-12-06T07:00:00Z')
const chat = { conversationId: 'cv1', channel: 'instagram' as const, customerMessages: 2, lastSender: 'customer' as const, lastAt: null, lastCustomerAt, humanActiveRecently: false, rows: [] }
const settings = { mode: 'assist' as const, dailyCap: 50, template: null, templateLanguage: null, assignMethod: 'round_robin', assignUserId: null }
let nextAcc = 0
const build = (over: Record<string, unknown> = {}) =>
  // a fresh account id each time: workspace-wide alerts are remembered per account and day
  buildDeps({ lead: { ...lead, account_id: `acc${++nextAcc}` }, settings, mode: 'assist', now: new Date('2026-12-06T10:00:00Z'), tz: 'Asia/Kolkata', chat, ...over } as never)

beforeEach(() => {
  h.profile = null; h.profileThrows = false; h.profileArgs = []; h.prompts = []; h.aiThrows = false; h.over = false; h.open = true; h.alerts = []; h.alertThrows = false; h.email = null
})

describe('the business profile in the assessment prompt', () => {
  const profile = {
    industry: 'Dance academy', tone: 'formal', reply_language: 'auto', instructions: 'Push the weekend batch.',
    qualification_questions: ['Which age group?'], hot_rules: [], focus_products: [], never_say: [],
    alerts_enabled: false, alert_channels: [], alert_on: [],
  }
  it('loads the lead agent profile of THIS account and adds its block', async () => {
    h.profile = profile
    const d = await build()
    await d.assess(false)
    expect(h.profileArgs[0]).toEqual(['acc' + nextAcc, 'lead'])
    expect(h.prompts[0]).toContain('BUSINESS PREFERENCES')
    expect(h.prompts[0]).toContain('Push the weekend batch.')
    // after every locked rule
    expect(h.prompts[0].indexOf('BUSINESS PREFERENCES')).toBeGreaterThan(h.prompts[0].indexOf('ACCURACY BLOCK'))
  })
  it('no profile saved: the prompt is the one it always was', async () => {
    h.profile = null
    await (await build()).assess(false)
    expect(h.prompts[0]).not.toContain('BUSINESS PREFERENCES')
    expect(h.prompts[0].endsWith('Use only facts in the chat. Never invent details.')).toBe(true)
  })
  it('the profile cannot be read (table not there yet): the assessment still runs without it', async () => {
    h.profileThrows = true
    const r = await (await build()).assess(false)
    expect(r).toMatchObject({ score: 'warm' })
    expect(h.prompts[0]).not.toContain('BUSINESS PREFERENCES')
  })
})

describe('RunDeps.alert', () => {
  it('sends a Lead AI alert with the lead, the chat, the first name only, the channel and the time they began waiting', async () => {
    const d = await build()
    await d.alert!({ kind: 'stuck', title: 'A customer is waiting for a reply', why: 'waiting', actions: ['Reply.'], sinceCustomer: true })
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toMatchObject({
      agentKey: 'lead', kind: 'stuck', leadId: 'l1', conversationId: 'cv1', customerName: 'Anu', channel: 'instagram',
      since: lastCustomerAt, actions: ['Reply.'], title: 'A customer is waiting for a reply', text: 'waiting',
    })
    expect(h.alerts[0].accountId).toBe(`acc${nextAcc}`)
    expect(h.alerts[0]).not.toHaveProperty('url')
  })
  it('a workspace-wide alert carries no lead, no chat and no name', async () => {
    const d = await build()
    await d.alert!({ kind: 'needs_advice', title: 'Budget', why: 'used up', actions: [], workspaceWide: true })
    expect(h.alerts[0]).toMatchObject({ kind: 'needs_advice', leadId: null, conversationId: null })
    expect(h.alerts[0]).not.toHaveProperty('customerName')
  })
  it('a workspace-wide alert goes once a day per workspace, however many leads ask', async () => {
    const same = { lead: { ...lead, account_id: 'same-acc' } }
    await (await build(same)).alert!({ kind: 'needs_advice', title: 'Budget', why: 'x', actions: [], workspaceWide: true })
    await (await build(same)).alert!({ kind: 'needs_advice', title: 'Budget', why: 'x', actions: [], workspaceWide: true })
    expect(h.alerts).toHaveLength(1)
  })
  it('a workspace-wide alert whose delivery failed is tried again on the next lead, not held back for the day', async () => {
    const same = { lead: { ...lead, account_id: 'retry-acc' } }
    h.alertThrows = true
    await (await build(same)).alert!({ kind: 'needs_advice', title: 'Budget', why: 'x', actions: [], workspaceWide: true })
    h.alertThrows = false
    await (await build(same)).alert!({ kind: 'needs_advice', title: 'Budget', why: 'x', actions: [], workspaceWide: true })
    expect(h.alerts).toHaveLength(2)
  })
  it('a workspace-wide advice alert says it can affect several leads', async () => {
    const d = await build({ lead: { ...lead, account_id: 'several-acc' } })
    await d.alert!({ kind: 'needs_advice', title: 'No template', why: 'None chosen.', actions: [], workspaceWide: true, dedupeKey: 'no_template' })
    expect(String(h.alerts[0].text)).toMatch(/^None chosen\..*several leads/)
  })
  it('two different reasons in one workspace are two alerts; the same reason from many leads is one', async () => {
    const same = { lead: { ...lead, account_id: 'reason-acc' } }
    const a = (code: string) => ({ kind: 'needs_advice' as const, title: code, why: 'x', actions: [], workspaceWide: true, dedupeKey: code })
    await (await build(same)).alert!(a('no_template'))
    await (await build(same)).alert!(a('no_template'))
    await (await build(same)).alert!(a('outside_window'))
    expect(h.alerts).toHaveLength(2)
  })
  it('waits for the team working hours like every message to staff', async () => {
    h.open = false
    await (await build()).alert!({ kind: 'stuck', title: 't', why: 'w', actions: [] })
    expect(h.alerts).toHaveLength(0)
  })
  it('a failing sender is swallowed', async () => {
    h.alertThrows = true
    await expect((await build()).alert!({ kind: 'stuck', title: 't', why: 'w', actions: [] })).resolves.toBeUndefined()
  })
})

describe('error alert when the AI call throws', () => {
  it('Assist: one error alert for the workspace that day, without the raw error, and the assessment returns null', async () => {
    h.aiThrows = true
    const same = { lead: { ...lead, account_id: 'ai-down' } }
    expect(await (await build(same)).assess(false)).toBeNull()
    expect(await (await build(same)).assess(false)).toBeNull() // a second lead in the same sweep
    expect(h.alerts).toHaveLength(1)
    expect(h.alerts[0]).toMatchObject({ kind: 'error', agentKey: 'lead' })
    expect(JSON.stringify(h.alerts[0])).not.toMatch(/sk-secret|503/)
  })
  it('Suggest mode writes nothing, so it alerts nobody', async () => {
    h.aiThrows = true
    expect(await (await build({ mode: 'suggest' })).assess(false)).toBeNull()
    expect(h.alerts).toHaveLength(0)
  })
  it('over budget is not an error here (the run raises its own needs_advice)', async () => {
    h.over = true
    expect(await (await build()).assess(false)).toBe('budget')
    expect(h.alerts).toHaveLength(0)
  })
})

describe('email', () => {
  it('sendFacts reports whether the contact has an address', async () => {
    const d = await build({ chat: { ...chat, channel: 'email' } })
    expect((await d.sendFacts('text')).hasEmail).toBe(false)
    h.email = '  '
    expect((await (await build({ chat: { ...chat, channel: 'email' } })).sendFacts('text')).hasEmail).toBe(false)
    h.email = 'anu@example.com'
    expect((await (await build({ chat: { ...chat, channel: 'email' } })).sendFacts('text')).hasEmail).toBe(true)
  })
  it('on other channels the flag is absent', async () => {
    expect(await (await build()).sendFacts('text')).not.toHaveProperty('hasEmail')
  })
})

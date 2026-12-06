import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Lead AI agent on every channel (not only WhatsApp), and the lead routing
 * method the workspace chose. Mocks follow deps.test.ts.
 */
const NOW = new Date('2026-12-06T10:00:00Z')
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000)

type Conv = { id: string; channel: string }
type Msg = { conversation_id: string; sender_type: string; content_text: string | null; transcript: null; content_type: string; media_filename: null; created_at: Date }
const msg = (conversation_id: string, sender_type: string, h: number): Msg => ({
  conversation_id, sender_type, content_text: 'hi', transcript: null, content_type: 'text', media_filename: null, created_at: hoursAgo(h),
})

const h = vi.hoisted(() => ({
  convs: [] as Array<{ id: string; channel: string }>,
  msgs: [] as unknown[],
  convWheres: [] as Array<Record<string, unknown>>,
  waText: [] as Array<Record<string, unknown>>,
  waTpl: [] as Array<Record<string, unknown>>,
  otherText: [] as Array<Record<string, unknown>>,
  routingRows: [] as Array<{ step_config: unknown }>,
  chooseArgs: [] as Array<Record<string, unknown>>,
  recorded: [] as Array<Record<string, unknown>>,
  templateCount: 1,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findMany: (a: { where: Record<string, unknown> }) => { h.convWheres.push(a.where); return Promise.resolve(h.convs) } },
    message: { findMany: () => Promise.resolve(h.msgs) },
    followUp: { count: () => Promise.resolve(0) },
    leadSettings: { findUnique: () => Promise.resolve(null) },
    leadAgentAction: { count: () => Promise.resolve(0), findMany: () => Promise.resolve([]) },
    contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', opt_in_status: 'opted_in' }) },
    contactTag: { count: () => Promise.resolve(0) },
    messageTemplate: {
      findFirst: () => Promise.resolve({ body_text: 'Hi {{1}}, still here.' }),
      count: () => Promise.resolve(h.templateCount),
    },
    automationStep: { findMany: () => Promise.resolve(h.routingRows) },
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
  chooseAssignee: (a: Record<string, unknown>) => { h.chooseArgs.push(a); return Promise.resolve({ userId: 'u9', name: 'Ravi', reason: 'chosen' }) },
  recordAssignment: (a: Record<string, unknown>) => { h.recorded.push(a); return Promise.resolve() },
}))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: () => Promise.resolve(true) }))
// WhatsApp keeps its own send path.
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: (a: Record<string, unknown>) => { h.waText.push(a); return Promise.resolve({}) },
  engineSendTemplate: (a: Record<string, unknown>) => { h.waTpl.push(a); return Promise.resolve({}) },
}))
// Every other channel goes through the one that already knows Instagram, Messenger, Telegram, website and email.
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: (a: Record<string, unknown>) => { h.otherText.push(a); return Promise.resolve({}) },
}))

import { buildDeps, gatherFacts } from './deps'
import { checkAutoSend } from './limits'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: hoursAgo(100), converted_at: null as Date | null, lost_at: null as Date | null, source: 'website', notes: null,
}
const settings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }

async function setup(convs: Conv[], msgs: Msg[]) {
  h.convs = convs
  h.msgs = msgs
  const { chat } = await gatherFacts(lead, 'acc', NOW, 'Asia/Kolkata')
  const deps = await buildDeps({ lead, settings, mode: 'autopilot', now: NOW, tz: 'Asia/Kolkata', chat })
  return { chat, deps }
}
async function verdict(convs: Conv[], msgs: Msg[], kind: 'text' | 'template' = 'text') {
  const { deps } = await setup(convs, msgs)
  const f = await deps.sendFacts(kind)
  return { f, v: checkAutoSend({ ...f, mode: 'autopilot' }) }
}

beforeEach(() => {
  h.convs = []; h.msgs = []; h.convWheres = []; h.waText = []; h.waTpl = []; h.otherText = []
  h.routingRows = []; h.chooseArgs = []; h.recorded = []; h.templateCount = 1
})

describe('reading the lead\'s chats', () => {
  it('looks at every supported channel, not only WhatsApp', async () => {
    await setup([{ id: 'ig1', channel: 'instagram' }], [msg('ig1', 'customer', 30), msg('ig1', 'bot', 28)])
    const ch = (h.convWheres[0].channel as { in?: string[] }).in
    expect(ch).toEqual(expect.arrayContaining(['whatsapp', 'instagram', 'facebook', 'telegram', 'website', 'email']))
    expect(h.convWheres[0]).toMatchObject({ account_id: 'acc', contact_id: 'ct1' })
  })

  it('the chat to send on is the most recent conversation, and its channel is known', async () => {
    const { chat, deps } = await setup(
      [{ id: 'ig1', channel: 'instagram' }, { id: 'wa1', channel: 'whatsapp' }],
      [msg('ig1', 'customer', 3), msg('wa1', 'customer', 50)],
    )
    expect(chat.conversationId).toBe('ig1')
    expect(chat.channel).toBe('instagram')
    expect(deps.channel).toBe('instagram')
  })

  it('the window is the one of the chat we send on, not of another channel', async () => {
    // WhatsApp wrote 1 hour ago, but the chat we would send on is Instagram, silent for 40 hours.
    const { f } = await verdict(
      [{ id: 'ig1', channel: 'instagram' }, { id: 'wa1', channel: 'whatsapp' }],
      [msg('wa1', 'customer', 1), msg('ig1', 'bot', 39), msg('ig1', 'customer', 40)],
    )
    expect(f.windowOpen).toBe(false)
  })
})

describe('Instagram', () => {
  it('lead inside 24 hours: the text is sent on Instagram, through the shared send path', async () => {
    const convs = [{ id: 'ig1', channel: 'instagram' }]
    const msgs = [msg('ig1', 'bot', 5), msg('ig1', 'customer', 10)]
    const { deps } = await setup(convs, msgs)
    const { f, v } = await verdict(convs, msgs)
    expect(f.channel).toBe('instagram')
    expect(f.windowOpen).toBe(true)
    expect(v).toEqual({ allow: true })
    await deps.send('text', 'Hello there')
    expect(h.otherText[0]).toMatchObject({ accountId: 'acc', conversationId: 'ig1', contactId: 'ct1', text: 'Hello there' })
    expect(h.waText).toHaveLength(0)
  })

  it('lead outside 24 hours: not sent, skipped with a clear reason, never a WhatsApp template', async () => {
    const { f, v } = await verdict([{ id: 'ig1', channel: 'instagram' }], [msg('ig1', 'bot', 30), msg('ig1', 'customer', 40)])
    expect(f.windowOpen).toBe(false)
    expect(v).toMatchObject({ allow: false, code: 'outside_window' })
    const { deps } = await setup([{ id: 'ig1', channel: 'instagram' }], [msg('ig1', 'bot', 30), msg('ig1', 'customer', 40)])
    const t = await deps.followUpTemplate()
    expect(t.ok).toBe(false)
    expect(!t.ok && t.reason).toMatch(/Instagram/)
    expect(!t.ok && t.reason).toMatch(/24/)
    await expect(deps.send('template', 'x', { name: 'follow_up', params: [] })).rejects.toThrow(/WhatsApp/)
    expect(h.waTpl).toHaveLength(0)
    expect(h.otherText).toHaveLength(0)
  })
})

describe('Telegram', () => {
  it('customer started the chat: allowed, no 24-hour window, sent on Telegram', async () => {
    const { f, v } = await verdict([{ id: 'tg1', channel: 'telegram' }], [msg('tg1', 'bot', 60), msg('tg1', 'customer', 90)])
    expect(f.channel).toBe('telegram')
    expect(f.windowOpen).toBe(true)
    expect(v).toEqual({ allow: true })
    const { deps } = await setup([{ id: 'tg1', channel: 'telegram' }], [msg('tg1', 'bot', 60), msg('tg1', 'customer', 90)])
    await deps.send('text', 'Hi')
    expect(h.otherText[0]).toMatchObject({ conversationId: 'tg1' })
  })

  it('the customer never wrote: not allowed', async () => {
    const { v } = await verdict([{ id: 'tg1', channel: 'telegram' }], [msg('tg1', 'bot', 60)])
    expect(v).toMatchObject({ allow: false, code: 'customer_not_started' })
  })
})

describe('email and website', () => {
  it('email is allowed as plain text', async () => {
    const { v } = await verdict([{ id: 'em1', channel: 'email' }], [msg('em1', 'bot', 30), msg('em1', 'customer', 100)])
    expect(v).toEqual({ allow: true })
  })
  it('website: allowed when the visitor wrote first', async () => {
    const { v } = await verdict([{ id: 'wb1', channel: 'website' }], [msg('wb1', 'bot', 50), msg('wb1', 'customer', 100)])
    expect(v).toEqual({ allow: true })
  })
})

describe('WhatsApp is unchanged', () => {
  it('24-hour window, text through the automations sender, template outside it', async () => {
    const { f, v } = await verdict([{ id: 'wa1', channel: 'whatsapp' }], [msg('wa1', 'bot', 5), msg('wa1', 'customer', 10)])
    expect(f.channel).toBe('whatsapp')
    expect(v).toEqual({ allow: true })
    const { deps } = await setup([{ id: 'wa1', channel: 'whatsapp' }], [msg('wa1', 'bot', 30), msg('wa1', 'customer', 40)])
    const closed = await deps.sendFacts('template')
    expect(closed.windowOpen).toBe(false)
    expect(closed.hasApprovedTemplate).toBe(true)
    expect(checkAutoSend({ ...closed, mode: 'autopilot' })).toEqual({ allow: true })
    await deps.send('text', 'Hello')
    expect(h.waText[0]).toMatchObject({ conversationId: 'wa1' })
    await deps.send('template', 'Hi Anu', { name: 'follow_up', params: ['Anu'], language: 'en' })
    expect(h.waTpl[0]).toMatchObject({ conversationId: 'wa1', templateName: 'follow_up' })
    expect(h.otherText).toHaveLength(0)
  })

  it('a lead with no chat at all: a plain, channel-neutral error', async () => {
    const { deps } = await setup([], [])
    await expect(deps.send('text', 'x')).rejects.toThrow(/no chat/i)
    await expect(deps.send('text', 'x')).rejects.not.toThrow(/WhatsApp/)
  })
})

describe('assigning follows the routing method the workspace chose', () => {
  const step = (cfg: Record<string, unknown>) => ({ step_config: cfg })

  it('least_busy configured: passes least_busy and records it', async () => {
    h.routingRows = [step({ assign_method: 'least_busy', team_user_ids: ['11111111-1111-4111-8111-111111111111'] })]
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ accountId: 'acc', method: 'least_busy', scope: 'lead-agent', teamUserIds: ['11111111-1111-4111-8111-111111111111'] })
    expect(h.recorded[0]).toMatchObject({ method: 'least_busy', recordType: 'lead', recordId: 'l1', source: 'lead_agent' })
  })

  it('specific configured: passes the named person', async () => {
    h.routingRows = [step({ assign_method: 'specific', assign_to: '22222222-2222-4222-8222-222222222222' })]
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'specific', userId: '22222222-2222-4222-8222-222222222222' })
    expect(h.recorded[0]).toMatchObject({ method: 'specific' })
  })

  it('older automations that stored only assign_to as a person mean specific', async () => {
    h.routingRows = [step({ assign_to: '22222222-2222-4222-8222-222222222222' })]
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'specific' })
  })

  it('nothing configured: round robin', async () => {
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'round_robin' })
    expect(h.recorded[0]).toMatchObject({ method: 'round_robin' })
  })

  it('an invalid method, "pool", or "specific" with no valid person falls back to round robin', async () => {
    for (const cfg of [{ assign_method: 'banana' }, { assign_method: 'pool' }, { assign_method: 'specific', assign_to: 'not-a-uuid' }, {}]) {
      h.routingRows = [step(cfg)]; h.chooseArgs = []; h.recorded = []
      const { deps } = await setup([], [])
      await deps.assign()
      expect(h.chooseArgs[0], JSON.stringify(cfg)).toMatchObject({ method: 'round_robin' })
      expect(h.recorded[0]).toMatchObject({ method: 'round_robin' })
    }
  })
})

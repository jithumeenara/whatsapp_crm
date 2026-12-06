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
  assignMethod: 'round_robin' as string,
  assignUserId: null as string | null,
  memberFound: true,
  memberWheres: [] as Array<Record<string, unknown>>,
  automationStepReads: 0,
  chooseArgs: [] as Array<Record<string, unknown>>,
  recorded: [] as Array<Record<string, unknown>>,
  templateCount: 1,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findMany: (a: { where: Record<string, unknown> }) => { h.convWheres.push(a.where); return Promise.resolve(h.convs) } },
    // Honours the where, order and take, so a mixed window of other chats' rows cannot hide a bug.
    message: {
      findMany: (a: { where: { conversation_id?: { in?: string[] }; sender_type?: { in?: string[] } }; take?: number }) => {
        const ids = a.where.conversation_id?.in
        const kinds = a.where.sender_type?.in
        const rows = (h.msgs as Msg[])
          .filter((m) => (!ids || ids.includes(m.conversation_id)) && (!kinds || kinds.includes(m.sender_type)))
          .sort((x, y) => y.created_at.getTime() - x.created_at.getTime())
        return Promise.resolve(a.take ? rows.slice(0, a.take) : rows)
      },
      groupBy: (a: { where: { conversation_id?: { in?: string[] }; sender_type?: string } }) => {
        const ids = a.where.conversation_id?.in
        const best = new Map<string, Date>()
        for (const m of h.msgs as Msg[]) {
          if ((ids && !ids.includes(m.conversation_id)) || (a.where.sender_type && m.sender_type !== a.where.sender_type)) continue
          const cur = best.get(m.conversation_id)
          if (!cur || m.created_at > cur) best.set(m.conversation_id, m.created_at)
        }
        return Promise.resolve([...best].map(([conversation_id, at]) => ({ conversation_id, _max: { created_at: at } })))
      },
    },
    followUp: { count: () => Promise.resolve(0) },
    leadSettings: { findUnique: () => Promise.resolve(null) },
    leadAgentAction: { count: () => Promise.resolve(0), findMany: () => Promise.resolve([]) },
    contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', opt_in_status: 'opted_in', email: 'anu@example.com' }) },
    contactTag: { count: () => Promise.resolve(0) },
    messageTemplate: {
      findFirst: () => Promise.resolve({ body_text: 'Hi {{1}}, still here.' }),
      count: () => Promise.resolve(h.templateCount),
    },
    // The old way: reading the method from an automation step. Must never be used again.
    automationStep: { findMany: () => { h.automationStepReads++; return Promise.resolve([]) } },
    profile: { findFirst: (a: { where: Record<string, unknown> }) => { h.memberWheres.push(a.where); return Promise.resolve(h.memberFound ? { user_id: 'x' } : null) } },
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
const baseSettings = { mode: 'autopilot' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }

async function setup(convs: Conv[], msgs: Msg[]) {
  const settings = { ...baseSettings, assignMethod: h.assignMethod as never, assignUserId: h.assignUserId }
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
  h.assignMethod = 'round_robin'; h.assignUserId = null; h.memberFound = true; h.memberWheres = []; h.automationStepReads = 0
  h.chooseArgs = []; h.recorded = []; h.templateCount = 1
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
    // Instagram is the chat the customer wrote in last, 40 hours ago. WhatsApp is older still: its age is not the window.
    const { f } = await verdict(
      [{ id: 'ig1', channel: 'instagram' }, { id: 'wa1', channel: 'whatsapp' }],
      [msg('wa1', 'customer', 60), msg('ig1', 'bot', 39), msg('ig1', 'customer', 40)],
    )
    expect(f.channel).toBe('instagram')
    expect(f.windowOpen).toBe(false)
  })

  it('sends on the chat the CUSTOMER wrote in last, not the one with the newest message of any kind', async () => {
    // Staff emailed yesterday (newest last_message_at), the customer wrote on WhatsApp 2 hours ago.
    const { chat, deps } = await setup(
      [{ id: 'em1', channel: 'email' }, { id: 'wa1', channel: 'whatsapp' }],
      [msg('em1', 'agent', 20), msg('em1', 'customer', 200), msg('wa1', 'customer', 2)],
    )
    expect(chat.conversationId).toBe('wa1')
    expect(chat.channel).toBe('whatsapp')
    expect(deps.channel).toBe('whatsapp')
    expect((await deps.sendFacts('text')).windowOpen).toBe(true)
  })

  it('no chat has a customer message: the most recently active chat (tie-break by last_message_at)', async () => {
    const { chat } = await setup(
      [{ id: 'ig1', channel: 'instagram' }, { id: 'wa1', channel: 'whatsapp' }],
      [msg('ig1', 'bot', 3), msg('wa1', 'bot', 50)],
    )
    expect(chat.conversationId).toBe('ig1')
    expect(chat.sendLastCustomerAt).toBeNull()
  })

  it('the send chat last customer message comes from its own query, not from the 60 newest mixed rows', async () => {
    // 70 agent messages in the chat bury the customer message (10 hours old) out of the 60-row window.
    const rows: Msg[] = []
    for (let i = 0; i < 70; i++) rows.push(msg('wa1', 'agent', 0.1 + i * 0.01))
    rows.push(msg('wa1', 'customer', 10))
    rows.push(msg('tg1', 'customer', 100))
    const convs = [{ id: 'wa1', channel: 'whatsapp' }, { id: 'tg1', channel: 'telegram' }]
    const { chat, deps } = await setup(convs, rows)
    expect(chat.conversationId).toBe('wa1')
    expect(chat.sendLastCustomerAt?.getTime()).toBe(hoursAgo(10).getTime())
    const f = await deps.sendFacts('text')
    expect(f.windowOpen).toBe(true)
    expect(f.customerStarted).toBe(true)
  })

  it('the customer newest message anywhere is not lost when another chat floods the window', async () => {
    const rows: Msg[] = []
    for (let i = 0; i < 70; i++) rows.push(msg('em1', 'agent', 0.1 + i * 0.01))
    rows.push(msg('wa1', 'customer', 5))
    const { chat } = await setup([{ id: 'em1', channel: 'email' }, { id: 'wa1', channel: 'whatsapp' }], rows)
    expect(chat.lastCustomerAt?.getTime()).toBe(hoursAgo(5).getTime())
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

describe('assigning follows the Lead AI agent own "Who gets new leads" setting', () => {
  const MEMBER = '22222222-2222-4222-8222-222222222222'

  it('round robin by default', async () => {
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ accountId: 'acc', method: 'round_robin', scope: 'lead-agent' })
    expect(h.recorded[0]).toMatchObject({ method: 'round_robin', recordType: 'lead', recordId: 'l1', source: 'lead_agent' })
  })

  it('least busy: passes least_busy and records it', async () => {
    h.assignMethod = 'least_busy'
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'least_busy' })
    expect(h.recorded[0]).toMatchObject({ method: 'least_busy' })
  })

  it('one person: that user, when they are a member of THIS account (checked with account_id)', async () => {
    h.assignMethod = 'specific'; h.assignUserId = MEMBER
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.memberWheres[0]).toMatchObject({ account_id: 'acc', user_id: MEMBER })
    expect(h.chooseArgs[0]).toMatchObject({ method: 'specific', userId: MEMBER })
    expect(h.recorded[0]).toMatchObject({ method: 'specific' })
  })

  it('one person who is no longer an active member (or sits in another account): falls back to round robin', async () => {
    h.assignMethod = 'specific'; h.assignUserId = MEMBER; h.memberFound = false
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'round_robin' })
    expect(h.chooseArgs[0]).not.toHaveProperty('userId')
  })

  it('one person chosen but no person stored: round robin', async () => {
    h.assignMethod = 'specific'; h.assignUserId = null
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'round_robin' })
  })

  it('leave in the pool: nobody is chosen, nothing recorded, and the reason says it was the setting', async () => {
    h.assignMethod = 'pool'
    const { deps } = await setup([], [])
    const r = await deps.assign()
    expect(r).toMatchObject({ userId: null, reason: expect.stringMatching(/pool by setting/i) })
    expect(h.chooseArgs).toHaveLength(0)
    expect(h.recorded).toHaveLength(0)
  })

  it('an unknown stored method is round robin', async () => {
    h.assignMethod = 'banana'
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.chooseArgs[0]).toMatchObject({ method: 'round_robin' })
  })

  it('never reads an automation step: editing an automation cannot change the agent', async () => {
    const { deps } = await setup([], [])
    await deps.assign()
    expect(h.automationStepReads).toBe(0)
  })
})

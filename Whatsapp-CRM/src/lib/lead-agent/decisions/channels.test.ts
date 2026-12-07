/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAsk, DecisionOption } from './contract'

/**
 * Delivery on Telegram and WhatsApp (channels.ts). Network and database are
 * mocked; what is checked is what would be sent, to whom, and what is remembered.
 */
const ACC = '11111111-1111-1111-1111-111111111111'
const NOW = new Date()

const h = vi.hoisted(() => ({
  chatOn: true,
  tgAlerts: true,
  bot: { token: 'tg-token' } as null | { token: string },
  members: [] as Array<Record<string, unknown>>,
  staff: null as null | Record<string, unknown>,
  remembered: [] as Array<{ channel: string; recipientKey: string; messageId: string }>,
  tgSent: [] as Array<{ method: string; body: Record<string, any> }>,
  tgFail: false,
  edits: [] as Array<Record<string, unknown>>,
  waButtons: [] as Array<Record<string, any>>,
  waLists: [] as Array<Record<string, any>>,
  waTexts: [] as Array<Record<string, any>>,
  waFail: false,
  fallback: [] as Array<Record<string, any>>,
  recentMessages: [] as Array<unknown>,
  core: { rememberMessage: vi.fn() },
  recipientCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatSettings: { findUnique: () => Promise.resolve({ enabled: h.chatOn }) },
    aiConfig: { findUnique: () => Promise.resolve({ handoff_alert_template: null, handoff_alert_params: null }) },
    message: { findMany: () => Promise.resolve(h.recentMessages) },
  },
}))
vi.mock('./access', () => ({
  recipientMembers: (_a: string, recipients: unknown, opts: Record<string, unknown>) => { h.recipientCalls.push({ recipients, ...opts }); return Promise.resolve(h.members) },
  findStaffMember: () => Promise.resolve(h.staff),
}))
vi.mock('./lookup', () => ({
  rememberedMessages: () => Promise.resolve(h.remembered),
}))
vi.mock('@/lib/lead-agent/decisions/core', () => ({ core: h.core }))
vi.mock('@/lib/ai-agents/alerts', () => ({ alertLinks: () => ({ leadUrl: 'https://crm.example.com/leads/abc', chatUrl: null, settingsUrl: null }) }))
vi.mock('@/lib/ai/telegram-alert-setting', () => ({ telegramAlertsOn: () => Promise.resolve(h.tgAlerts) }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve(h.bot) }))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: (_t: string, method: string, body: Record<string, any>) => {
    if (h.tgFail) return Promise.reject(new Error('Telegram: chat not found'))
    h.tgSent.push({ method, body })
    return Promise.resolve({ message_id: 900 + h.tgSent.length })
  },
  editMessageText: (_t: string, a: Record<string, unknown>) => { h.edits.push(a); return Promise.resolve(true) },
}))
vi.mock('@/lib/whatsapp/resolve-config', () => ({ resolveWhatsAppConfig: () => Promise.resolve({ id: 'cfg1', phone_number_id: 'pn1', access_token: 'enc' }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'wa-token' }))
vi.mock('@/lib/whatsapp/staff-alert', () => ({
  sendStaffAlert: (a: Record<string, any>) => { h.fallback.push(a); return Promise.resolve({ sent: 1, failed: [] }) },
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendInteractiveButtons: (a: Record<string, any>) => { if (h.waFail) return Promise.reject(new Error('(#131047) Re-engagement message to 919847012345')); h.waButtons.push(a); return Promise.resolve({ messageId: 'wamid.B1' }) },
  sendInteractiveList: (a: Record<string, any>) => { h.waLists.push(a); return Promise.resolve({ messageId: 'wamid.L1' }) },
  sendTextMessage: (a: Record<string, any>) => { h.waTexts.push(a); return Promise.resolve({ messageId: 'wamid.T1' }) },
}))

import { deliverToMember, delivery } from './channels'

const THREE: DecisionOption[] = [
  { key: 'make_lead', label: 'Make it a lead', recommended: true },
  { key: 'not_lead', label: 'Not a lead' },
  { key: 'write_reply', label: 'Write a reply' },
]
function ask(n: number, options = THREE, over: Partial<DecisionAsk> = {}): DecisionAsk {
  const hex = n.toString(16).padStart(12, '0')
  return {
    decisionId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4b5e-9c3d-000000000001`, accountId: ACC, kind: 'make_lead', urgent: false, level: 'owner',
    headline: `Anu asked about fees ${n}`, fields: [{ label: 'Lead', value: 'Anu' }], options, leadId: 'abc', conversationId: null, ...over,
  }
}
const tgMember = { memberId: 'm1', userId: 'u1', firstName: 'Jithul', role: 'owner', channel: 'telegram', recipientKey: '5123456789', address: '5123456789', lastInboundAt: null }
const waMember = (lastInboundAt: Date | null) => ({ memberId: 'm2', userId: 'u2', firstName: 'Anu', role: 'admin', channel: 'whatsapp', recipientKey: '919847012345', address: '919847012345', lastInboundAt })
const recipients = [{ userId: 'u1', level: 'owner' as const }]

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'channels-test-secret'
  Object.assign(h, { chatOn: true, tgAlerts: true, bot: { token: 'tg-token' }, members: [], staff: null, remembered: [], tgSent: [], tgFail: false, edits: [], waButtons: [], waLists: [], waTexts: [], waFail: false, fallback: [], recentMessages: [], recipientCalls: [] })
  h.core.rememberMessage.mockReset().mockResolvedValue(undefined)
})

describe('Telegram delivery', () => {
  it('sends one keyboard message to each linked recipient and remembers its id', async () => {
    h.members = [tgMember]
    const r = await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })
    expect(r.delivered).toBe(1)
    expect(h.tgSent).toHaveLength(1)
    const sent = h.tgSent[0]
    expect(sent.method).toBe('sendMessage')
    expect(sent.body).toMatchObject({ chat_id: '5123456789', parse_mode: 'HTML', protect_content: true })
    const buttons = sent.body.reply_markup.inline_keyboard.flat().filter((b: { callback_data?: string }) => b.callback_data)
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(['⭐ Make it a lead', 'Not a lead', 'Write a reply'])
    expect(h.core.rememberMessage).toHaveBeenCalledWith({ accountId: ACC, decisionId: ask(1).decisionId, channel: 'telegram', recipientKey: '5123456789', messageId: '901' })
  })

  it('a batch is one message with a row per item; its message id is marked so a typed reply never matches it', async () => {
    h.members = [tgMember]
    const asks = Array.from({ length: 7 }, (_, i) => ask(i + 1))
    const r = await delivery.deliver({ accountId: ACC, asks, recipients })
    // 7 asks → a message of 5 and a message of 2
    expect(r.delivered).toBe(2)
    expect(h.tgSent[0].body.reply_markup.inline_keyboard).toHaveLength(5)
    expect(h.tgSent[1].body.reply_markup.inline_keyboard).toHaveLength(2)
    expect(h.core.rememberMessage).toHaveBeenCalledTimes(7)
    for (const [args] of h.core.rememberMessage.mock.calls) expect(args.messageId.startsWith('b|')).toBe(true)
  })

  it('asks the access rules for urgent when any ask is urgent', async () => {
    h.members = [tgMember]
    await delivery.deliver({ accountId: ACC, asks: [ask(1, THREE, { urgent: true })], recipients })
    expect(h.recipientCalls[0]).toMatchObject({ urgent: true, recipients })
  })

  it('sends nothing when nobody qualifies, Admin Chat is off, Telegram alerts are off or no bot is connected', async () => {
    expect((await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })).delivered).toBe(0)
    h.members = [tgMember]
    h.chatOn = false
    expect((await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })).delivered).toBe(0)
    h.chatOn = true
    h.tgAlerts = false
    expect((await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })).delivered).toBe(0)
    h.tgAlerts = true
    h.bot = null
    expect((await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })).delivered).toBe(0)
    expect(h.tgSent).toHaveLength(0)
  })

  it('never throws when Telegram refuses, and counts nothing delivered', async () => {
    h.members = [tgMember]
    h.tgFail = true
    await expect(delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })).resolves.toEqual({ delivered: 0 })
    expect(h.core.rememberMessage).not.toHaveBeenCalled()
  })

  it('does not send an ask that has no answerable option', async () => {
    h.members = [tgMember]
    const r = await delivery.deliver({ accountId: ACC, asks: [ask(1, [] as DecisionOption[])], recipients })
    expect(r.delivered).toBe(0)
    expect(h.tgSent).toHaveLength(0)
  })

  it('no phone number is in anything sent', async () => {
    h.members = [tgMember]
    await delivery.deliver({ accountId: ACC, asks: [ask(1, THREE, { headline: 'Reach 919847012345 about fees', customerQuestion: 'call +91 98470 12345' })], recipients })
    expect(JSON.stringify(h.tgSent)).not.toMatch(/919847012345|98470 12345/)
  })
})

describe('WhatsApp delivery', () => {
  it('inside the 24-hour window: reply buttons for up to three options, wamid remembered', async () => {
    h.members = [waMember(new Date(NOW.getTime() - 60 * 60_000))]
    const r = await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })
    expect(r.delivered).toBe(1)
    expect(h.waButtons).toHaveLength(1)
    expect(h.waButtons[0]).toMatchObject({ to: '919847012345', phoneNumberId: 'pn1', accessToken: 'wa-token' })
    expect(h.waButtons[0].buttons).toHaveLength(3)
    for (const b of h.waButtons[0].buttons) expect(Array.from(b.title).length).toBeLessThanOrEqual(20)
    expect(h.fallback).toHaveLength(0)
    expect(h.core.rememberMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp', recipientKey: '919847012345', messageId: 'wamid.B1' }))
  })

  it('more than three options use a list of at most ten rows', async () => {
    h.members = [waMember(new Date(NOW.getTime() - 60 * 60_000))]
    const six: DecisionOption[] = [...THREE, { key: 'pool', label: 'Leave in pool' }, { key: 'snooze_30', label: '30 min' }, { key: 'snooze_60', label: '1 hour' }]
    await delivery.deliver({ accountId: ACC, asks: [ask(1, six)], recipients })
    expect(h.waLists).toHaveLength(1)
    expect(h.waLists[0].sections[0].rows.length).toBeLessThanOrEqual(10)
    expect(h.waButtons).toHaveLength(0)
  })

  it('a batch is one list message', async () => {
    h.members = [waMember(new Date(NOW.getTime() - 60 * 60_000))]
    const r = await delivery.deliver({ accountId: ACC, asks: Array.from({ length: 5 }, (_, i) => ask(i + 1)), recipients })
    expect(r.delivered).toBe(1)
    expect(h.waLists).toHaveLength(1)
    expect(h.waLists[0].sections[0].rows).toHaveLength(10)
    expect(h.core.rememberMessage.mock.calls.every(([a]) => a.messageId === 'b|wamid.L1')).toBe(true)
  })

  it('outside the window: the staff-alert path with a link and no buttons', async () => {
    h.members = [waMember(new Date(NOW.getTime() - 40 * 3_600_000))]
    const r = await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })
    expect(r.delivered).toBe(1)
    expect(h.waButtons).toHaveLength(0)
    expect(h.waLists).toHaveLength(0)
    expect(h.fallback).toHaveLength(1)
    expect(h.fallback[0].numbers).toEqual(['919847012345'])
    expect(h.fallback[0].text).toContain('https://crm.example.com/leads/abc')
    expect(h.fallback[0].text).not.toMatch(/lad:/)
    expect(h.core.rememberMessage).not.toHaveBeenCalled()
  })

  it('a member who never wrote in has no window', async () => {
    h.members = [waMember(null)]
    await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })
    expect(h.waButtons).toHaveLength(0)
    expect(h.fallback).toHaveLength(1)
  })

  it('when Meta refuses the buttons the link-only text is sent instead, with no number in the log', async () => {
    h.members = [waMember(new Date(NOW.getTime() - 60 * 60_000))]
    h.waFail = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients })
    expect(r.delivered).toBe(1)
    expect(h.fallback).toHaveLength(1)
    expect(JSON.stringify(log.mock.calls)).not.toContain('919847012345')
    log.mockRestore()
  })
})

describe('after a decision', () => {
  it('replaces the Telegram ask with the summary and removes its keyboard', async () => {
    h.remembered = [
      { channel: 'telegram', recipientKey: '5123456789', messageId: '901' },
      { channel: 'telegram', recipientKey: '5123456789', messageId: 'b|902' },
    ]
    await delivery.markDecided({ accountId: ACC, decisionId: ask(1).decisionId, summary: 'Anu — made a lead, decided by Jithul' })
    expect(h.edits).toEqual([{ chatId: '5123456789', messageId: 901, html: '✅ Anu — made a lead, decided by Jithul' }])
  })

  it('escapes the summary', async () => {
    h.remembered = [{ channel: 'telegram', recipientKey: '5123456789', messageId: '901' }]
    await delivery.markDecided({ accountId: ACC, decisionId: ask(1).decisionId, summary: '✅ <b>x</b>' })
    expect(h.edits[0]).toMatchObject({ html: '✅ &lt;b&gt;x&lt;/b&gt;' })
  })

  it('sends a one-line WhatsApp confirmation only inside the window', async () => {
    h.remembered = [{ channel: 'whatsapp', recipientKey: '919847012345', messageId: 'wamid.B1' }]
    h.staff = waMember(new Date(NOW.getTime() - 3_600_000))
    await delivery.markDecided({ accountId: ACC, decisionId: ask(1).decisionId, summary: 'Anu — made a lead, decided by Jithul' })
    expect(h.waTexts).toHaveLength(1)
    expect(h.waTexts[0]).toMatchObject({ to: '919847012345', text: '✅ Anu — made a lead, decided by Jithul' })
    h.waTexts = []
    h.staff = waMember(new Date(NOW.getTime() - 40 * 3_600_000))
    await delivery.markDecided({ accountId: ACC, decisionId: ask(1).decisionId, summary: 'x' })
    expect(h.waTexts).toHaveLength(0)
  })

  it('does nothing, quietly, when nothing was remembered', async () => {
    await expect(delivery.markDecided({ accountId: ACC, decisionId: ask(1).decisionId, summary: 'x' })).resolves.toBeUndefined()
    expect(h.edits).toHaveLength(0)
  })
})

describe('the follow-up ask to one person', () => {
  const sendAsk = ask(1, [{ key: 'send_reply', label: 'Send' }, { key: 'edit_reply', label: 'Edit' }], { pendingReply: 'Fee is 5000' })

  it('goes only to that verified Telegram member', async () => {
    h.staff = tgMember
    expect(await deliverToMember({ accountId: ACC, ask: sendAsk, channel: 'telegram', senderKey: '5123456789' })).toBe(true)
    expect(h.tgSent).toHaveLength(1)
    expect(h.tgSent[0].body.chat_id).toBe('5123456789')
    expect(h.tgSent[0].body.text).toContain('Fee is 5000')
  })

  it('on WhatsApp it uses the number they just wrote to, window open', async () => {
    h.staff = waMember(null)
    expect(await deliverToMember({ accountId: ACC, ask: sendAsk, channel: 'whatsapp', senderKey: '919847012345', from: { phoneNumberId: 'pn-9', accessToken: 'tok-9' } })).toBe(true)
    expect(h.waButtons[0]).toMatchObject({ phoneNumberId: 'pn-9', accessToken: 'tok-9', to: '919847012345' })
    expect(h.waButtons[0].buttons.map((b: { title: string }) => b.title)).toEqual(['Send', 'Edit'])
  })

  it('a person who is no longer a member gets nothing', async () => {
    h.staff = null
    expect(await deliverToMember({ accountId: ACC, ask: sendAsk, channel: 'telegram', senderKey: '5123456789' })).toBe(false)
    expect(h.tgSent).toHaveLength(0)
  })
})

/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Lead AI "ask the owner" answers inside the Telegram webhook, and the proof
 * that nothing else changed: other buttons still reach the customer button
 * handler, and Admin Chat still sees its text.
 */
const h = vi.hoisted(() => ({
  sent: [] as Array<{ method: string; body: Record<string, any> }>,
  answered: [] as string[],
  threadCalls: 0,
  adminCalls: [] as Array<Record<string, any>>,
  adminConsumes: false,
  decisionButton: vi.fn(),
  decisionReply: vi.fn(),
  deliverNext: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    telegramBot: { update: () => Promise.resolve({}) },
    $transaction: () => { h.threadCalls += 1; return Promise.resolve({ contactId: 'c1', conversationId: 'v1', contactCreated: false }) },
    message: { findFirst: () => Promise.resolve(null) },
    conversation: { findUnique: () => Promise.resolve(null) },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: () => Promise.resolve({ consumed: false }) }))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: () => Promise.resolve({ matched: 0 }) }))
vi.mock('@/lib/whatsapp/spam-guard', () => ({ isContactBlocked: () => Promise.resolve({ blocked: false }), checkForFlood: () => Promise.resolve(false) }))
vi.mock('@/lib/agents/presence', () => ({ shouldReleaseOnReturn: () => false }))
vi.mock('@/lib/ai/auto-reply', () => ({ autoReplyToMessage: () => Promise.resolve('replied') }))
vi.mock('@/lib/leads/auto-create', () => ({ autoCreateLead: () => Promise.resolve() }))
vi.mock('@/lib/contacts/dedupe', () => ({ findExistingContact: () => Promise.resolve(null) }))
vi.mock('@/lib/contacts/merge', () => ({ mergeContacts: () => Promise.resolve() }))
vi.mock('@/lib/admin-chat/engine', () => ({
  handleAdminChatInbound: (a: Record<string, any>) => { h.adminCalls.push(a); return Promise.resolve(h.adminConsumes) },
}))
vi.mock('./api', () => ({
  answerCallbackQuery: (_t: string, id: string) => { h.answered.push(id); return Promise.resolve(true) },
  fileDownloadUrl: () => Promise.resolve({ url: 'https://example.invalid/f', size: 1 }),
  tgCall: (_t: string, method: string, body: Record<string, any>) => { h.sent.push({ method, body }); return Promise.resolve({ message_id: 1 }) },
}))
vi.mock('./outbound', () => ({ sendToTelegram: () => Promise.resolve() }))
vi.mock('@/lib/lead-agent/decisions/inbound', () => ({
  handleDecisionButton: (...a: unknown[]) => h.decisionButton(...a),
  handleDecisionReply: (...a: unknown[]) => h.decisionReply(...a),
}))
vi.mock('@/lib/lead-agent/decisions/channels', () => ({ deliverToMember: (...a: unknown[]) => h.deliverNext(...a) }))

import { handleTelegramUpdate } from './inbound'

const bot = { id: 'b1', accountId: 'acc-1', userId: 'u1', username: 'bot', token: 'tok', webhookSecret: 's' }
const person = { id: 5123456789, is_bot: false, first_name: 'Jithul' }
const chat = { id: 5123456789, type: 'private' }
const press = (data: string) => ({ update_id: 1, callback_query: { id: 'q1', from: person, data, message: { message_id: 9, chat } } })
const text = (t: string, extra: Record<string, unknown> = {}) => ({ update_id: 2, message: { message_id: 12, from: person, chat, text: t, ...extra } })

beforeEach(() => {
  h.sent = []
  h.answered = []
  h.threadCalls = 0
  h.adminCalls = []
  h.adminConsumes = false
  h.decisionButton.mockReset().mockResolvedValue({ text: 'Made a lead.' })
  h.decisionReply.mockReset().mockResolvedValue({ handled: false })
  h.deliverNext.mockReset().mockResolvedValue(true)
})

describe('buttons', () => {
  it('a customer button (not lad:) still goes to the customer button handler, untouched', async () => {
    const r = await handleTelegramUpdate(bot, press('opt_1'))
    expect(h.answered).toEqual(['q1'])
    expect(h.decisionButton).not.toHaveBeenCalled()
    expect(h.threadCalls).toBeGreaterThan(0) // handleButton ran: it looked the thread up
    expect(r).toEqual({ handled: true })
  })

  it('a lad: button is answered by Lead AI before the generic handler and never reaches it', async () => {
    const r = await handleTelegramUpdate(bot, press('lad:6f1c2a401111:100:AbCdEfGhIj'))
    expect(h.answered).toEqual(['q1'])
    expect(h.decisionButton).toHaveBeenCalledWith({ accountId: 'acc-1', channel: 'telegram', senderKey: '5123456789', payload: 'lad:6f1c2a401111:100:AbCdEfGhIj' })
    expect(h.threadCalls).toBe(0)
    expect(r).toEqual({ handled: true, reason: 'lead_decision' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].body).toMatchObject({ chat_id: '5123456789', text: 'Made a lead.', parse_mode: 'HTML' })
  })

  it('the result is escaped and shown as text only', async () => {
    h.decisionButton.mockResolvedValue({ text: "This button isn't for you. <b>" })
    await handleTelegramUpdate(bot, press('lad:6f1c2a401111:100:AbCdEfGhIj'))
    expect(h.sent[0].body.text).toBe("This button isn't for you. &lt;b&gt;")
  })

  it('a follow-up ask removes the old keyboard and is shown to that person only', async () => {
    const next = { decisionId: 'd1' }
    h.decisionButton.mockResolvedValue({ text: 'Here is what I will send.', next, clearButtons: true })
    await handleTelegramUpdate(bot, press('lad:6f1c2a401111:100:AbCdEfGhIj'))
    expect(h.sent.map((s) => s.method)).toEqual(['sendMessage', 'editMessageReplyMarkup'])
    expect(h.deliverNext).toHaveBeenCalledWith({ accountId: 'acc-1', ask: next, channel: 'telegram', senderKey: '5123456789' })
  })

  it('a lad: payload inside a Telegram Business chat is not a staff answer', async () => {
    const e = press('lad:6f1c2a401111:100:AbCdEfGhIj')
    ;(e.callback_query.message as Record<string, unknown>).business_connection_id = 'bc1'
    await handleTelegramUpdate(bot, e)
    expect(h.decisionButton).not.toHaveBeenCalled()
  })
})

describe('messages', () => {
  it('Admin Chat text without a reply works as before', async () => {
    h.adminConsumes = true
    const r = await handleTelegramUpdate(bot, text('ADMIN'))
    expect(h.decisionReply).not.toHaveBeenCalled()
    expect(h.adminCalls).toHaveLength(1)
    expect(h.adminCalls[0]).toMatchObject({ accountId: 'acc-1', channel: 'telegram', senderKey: '5123456789', text: 'ADMIN' })
    expect(r).toEqual({ handled: true, reason: 'admin_chat' })
  })

  it('a reply to one of Lead AI\'s asks is the answer and never reaches Admin Chat', async () => {
    h.decisionReply.mockResolvedValue({ handled: true, text: 'Send this to the customer?' })
    const r = await handleTelegramUpdate(bot, text('Fee is 5000', { reply_to_message: { message_id: 77 } }))
    expect(h.decisionReply).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc-1', channel: 'telegram', senderKey: '5123456789', repliedToMessageId: '77', text: 'Fee is 5000' }))
    expect(h.adminCalls).toHaveLength(0)
    expect(r).toEqual({ handled: true, reason: 'lead_decision' })
    expect(h.sent[0].body.text).toBe('Send this to the customer?')
  })

  it('a reply that is not to an ask falls through to Admin Chat unchanged', async () => {
    h.adminConsumes = true
    const r = await handleTelegramUpdate(bot, text('ADMIN', { reply_to_message: { message_id: 5 } }))
    expect(h.decisionReply).toHaveBeenCalledTimes(1)
    expect(h.adminCalls).toHaveLength(1)
    expect(r).toEqual({ handled: true, reason: 'admin_chat' })
  })

  it('a voice reply to an ask is handed over with a way to fetch its audio', async () => {
    h.decisionReply.mockResolvedValue({ handled: true, text: 'Send it?' })
    await handleTelegramUpdate(bot, { update_id: 3, message: { message_id: 13, from: person, chat, voice: { file_id: 'f1', mime_type: 'audio/ogg' }, reply_to_message: { message_id: 77 } } })
    const args = h.decisionReply.mock.calls[0][0]
    expect(args.repliedToMessageId).toBe('77')
    expect(typeof args.audio).toBe('function')
    expect(h.adminCalls).toHaveLength(0)
  })

  it('a failing Lead AI handler never breaks the message: it falls through', async () => {
    h.decisionReply.mockRejectedValue(new Error('boom'))
    h.adminConsumes = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await handleTelegramUpdate(bot, text('ADMIN', { reply_to_message: { message_id: 5 } }))
    log.mockRestore()
    expect(r).toEqual({ handled: true, reason: 'admin_chat' })
  })
})

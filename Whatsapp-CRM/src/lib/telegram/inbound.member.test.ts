/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * "/start mb<code>" in the Telegram webhook belongs to a team member linking
 * their own Telegram. Nothing else changes: every other message still goes
 * the way it went before (Admin Chat, contacts, buttons).
 */
const h = vi.hoisted(() => ({
  sent: [] as Array<{ method: string; body: Record<string, any> }>,
  threadCalls: 0,
  adminCalls: 0,
  memberCalls: [] as any[],
  memberResult: { handled: true, reason: 'member_link' } as any,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    telegramBot: { update: () => Promise.resolve({}) },
    $transaction: () => { h.threadCalls += 1; return Promise.resolve({ contactId: 'c1', conversationId: 'v1', contactCreated: false }) },
    $queryRaw: () => Promise.resolve([]),
    $executeRaw: () => Promise.resolve(0),
    message: { findFirst: () => Promise.resolve(null), create: (a: any) => Promise.resolve({ id: 'm1', ...a.data }), count: () => Promise.resolve(1) },
    conversation: { findUnique: () => Promise.resolve(null) },
    contact: { findFirst: () => Promise.resolve(null) },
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
vi.mock('@/lib/admin-chat/engine', () => ({ handleAdminChatInbound: () => { h.adminCalls += 1; return Promise.resolve(false) } }))
vi.mock('./api', () => ({
  answerCallbackQuery: () => Promise.resolve(true),
  fileDownloadUrl: () => Promise.resolve({ url: 'https://example.invalid/f', size: 1 }),
  tgCall: (_t: string, method: string, body: Record<string, any>) => { h.sent.push({ method, body }); return Promise.resolve({ message_id: 1 }) },
}))
vi.mock('./outbound', () => ({ sendToTelegram: () => Promise.resolve() }))
vi.mock('@/lib/notifications/member-telegram', () => ({
  handleMemberLinkMessage: (...a: unknown[]) => { h.memberCalls.push(a); return Promise.resolve(h.memberResult) },
}))

import { handleTelegramUpdate } from './inbound'

const bot = { id: 'b1', accountId: 'acc-1', userId: 'u1', username: 'bot', token: 'tok', webhookSecret: 's' }
const person = { id: 5123456789, is_bot: false, first_name: 'Anu', username: 'anu_k' }
const chat = { id: 5123456789, type: 'private' }
const text = (t: string, extra: Record<string, unknown> = {}) => ({ update_id: 2, message: { message_id: 12, from: person, chat, text: t, ...extra } })
const CODE = 'mb' + 'A'.repeat(24)

beforeEach(() => {
  h.sent = []
  h.threadCalls = 0
  h.adminCalls = 0
  h.memberCalls = []
  h.memberResult = { handled: true, reason: 'member_link' }
})

describe('/start mb<code>', () => {
  it('goes to the member-link handler and never becomes a customer contact', async () => {
    const r = await handleTelegramUpdate(bot, text(`/start ${CODE}`))
    expect(r).toEqual({ handled: true, reason: 'member_link' })
    expect(h.memberCalls).toHaveLength(1)
    expect((h.memberCalls[0][1] as any).startPayload).toBe(CODE)
    expect(h.threadCalls).toBe(0)
    expect(h.adminCalls).toBe(0)
  })
})

describe('everything else is unchanged', () => {
  it.each([
    ['a plain "hi"', text('hi')],
    ['a start link with another payload', text('/start d' + '0'.repeat(52))],
    ['a payload that only looks like mb (too short)', text('/start mb' + 'A'.repeat(10))],
    ['an owner alert-number link (al…)', text('/start al' + 'A'.repeat(24))],
    ['a bare /start', text('/start')],
  ])('%s never reaches the member-link handler', async (_n, update) => {
    await handleTelegramUpdate(bot, update)
    expect(h.memberCalls).toHaveLength(0)
  })

  it('a plain text message still reaches Admin Chat first, as before', async () => {
    await handleTelegramUpdate(bot, text('hello there'))
    expect(h.adminCalls).toBe(1)
    expect(h.threadCalls).toBeGreaterThan(0)
  })

  it('when the member-link handler declines (null), the webhook carries on as before', async () => {
    h.memberResult = null
    await handleTelegramUpdate(bot, text(`/start ${CODE}`))
    expect(h.memberCalls).toHaveLength(1)
    expect(h.threadCalls).toBeGreaterThan(0)
  })
})

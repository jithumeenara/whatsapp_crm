import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-12): while the assistant thinks, the
 * customer sees "typing…" — WhatsApp had it; Instagram and Messenger only
 * showed it a moment before the send, and Telegram never. It never throws
 * and never blocks the reply.
 */
const calls: Array<{ kind: string; args: unknown[] }> = []
let telegramChat: string | null = '555'

vi.mock('@/lib/meta/social-messaging', () => ({
  loadSocialTarget: async (...args: unknown[]) => { calls.push({ kind: 'target', args }); return { channel: args[2], recipientId: 'r1' } },
  socialSenderAction: async (...args: unknown[]) => { calls.push({ kind: 'action', args }) },
}))
vi.mock('@/lib/telegram/store', () => ({
  TELEGRAM_CHANNEL: 'telegram',
  botForAccount: async () => ({ token: '1:x' }),
}))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: async (...args: unknown[]) => { calls.push({ kind: 'tg', args }); return true },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        calls.push({ kind: 'conv', args: [where] })
        return telegramChat ? { telegram_business_connection_id: null, contact: { telegram_id: telegramChat } } : null
      },
    },
  },
}))

const { showTypingOnChannel } = await import('./channel-typing')
const base = { accountId: 'acc', conversationId: 'c1', contactId: 'ct1' }

beforeEach(() => {
  calls.length = 0
  telegramChat = '555'
})

describe('showTypingOnChannel', () => {
  it('Instagram and Messenger send typing_on to the contact', async () => {
    await showTypingOnChannel({ ...base, channel: 'instagram' })
    await showTypingOnChannel({ ...base, channel: 'facebook' })
    const actions = calls.filter((c) => c.kind === 'action')
    expect(actions).toHaveLength(2)
    expect(actions[0].args[1]).toBe('typing_on')
    expect(calls.filter((c) => c.kind === 'target').map((c) => c.args)).toEqual([['acc', 'ct1', 'instagram'], ['acc', 'ct1', 'facebook']])
  })

  it('Telegram sends the typing chat action to this conversation, in this account', async () => {
    await showTypingOnChannel({ ...base, channel: 'telegram' })
    expect(calls.find((c) => c.kind === 'conv')?.args[0]).toMatchObject({ id: 'c1', account_id: 'acc' })
    const tg = calls.find((c) => c.kind === 'tg')
    expect(tg?.args[1]).toBe('sendChatAction')
    expect(tg?.args[2]).toMatchObject({ chat_id: '555', action: 'typing' })
  })

  it('a Telegram thread with no chat sends nothing and does not throw', async () => {
    telegramChat = null
    await expect(showTypingOnChannel({ ...base, channel: 'telegram' })).resolves.toBeUndefined()
    expect(calls.some((c) => c.kind === 'tg')).toBe(false)
  })

  it('WhatsApp and website are left to their own paths', async () => {
    await showTypingOnChannel({ ...base, channel: 'whatsapp' })
    await showTypingOnChannel({ ...base, channel: 'website' })
    expect(calls).toHaveLength(0)
  })
})

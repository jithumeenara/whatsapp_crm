import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): a customer on Instagram,
 * Messenger or Telegram who answers "yes, that is right" about their photo
 * must be answered on that same channel. answerImageConfirmation always
 * handed the confirmed reading to the assistant as channel 'whatsapp', so
 * the reply would have been sent down the WhatsApp path (or skipped as a
 * channel the account did not enable).
 */
const h = vi.hoisted(() => ({
  autoReplies: [] as Array<{ channel: string; conversationId: string }>,
  channel: 'instagram' as string,
}))

const ASKED_AT = Date.now() - 60_000
const IMAGE_ID = '11111111-2222-4333-8444-555555555555'

vi.mock('@/lib/db', () => ({
  prisma: {
    message: {
      findMany: async (q: { where: { sender_type?: string } }) =>
        q.where.sender_type === 'system'
          ? [
              {
                content_text: `Asked the customer to confirm what was read from their image (image: ${IMAGE_ID}, lang: en, asked: ${ASKED_AT}). Waiting for their answer.`,
                created_at: new Date(ASKED_AT),
              },
            ]
          : [{ content_text: 'yes' }],
      count: async () => 0,
      create: async () => ({ id: 'note-1' }),
      findFirst: async () => ({ transcript: 'A prescription.', content_text: null, content_type: 'image', media_filename: null }),
    },
    conversation: {
      findFirst: async () => ({ channel: h.channel }),
    },
  },
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: async () => ({ whatsapp_message_id: 'x' }),
  engineSendInteractiveButtons: async () => ({ whatsapp_message_id: 'y' }),
}))
vi.mock('./auto-reply', () => ({
  autoReplyToMessage: async (a: { channel: string; conversationId: string }) => {
    h.autoReplies.push({ channel: a.channel, conversationId: a.conversationId })
    return 'replied'
  },
}))

const { answerImageConfirmation } = await import('./image-confirm')

beforeEach(() => {
  h.autoReplies.length = 0
})

describe('answerImageConfirmation keeps the customer on their channel', () => {
  for (const channel of ['instagram', 'facebook', 'telegram', 'whatsapp']) {
    it(`a "yes" on ${channel} is answered on ${channel}`, async () => {
      h.channel = channel
      const handled = await answerImageConfirmation({
        accountId: 'acc',
        userId: 'u',
        conversationId: 'conv-1',
        contactId: 'c',
        answer: 'yes',
      })
      expect(handled).toBe(true)
      await new Promise((r) => setTimeout(r, 0))
      expect(h.autoReplies).toEqual([{ channel, conversationId: 'conv-1' }])
    })
  }
})

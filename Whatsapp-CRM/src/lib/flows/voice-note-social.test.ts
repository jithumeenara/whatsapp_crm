import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): engineSendVoiceNote sent every
 * channel except website/Telegram down the WhatsApp path, so a voice reply
 * on Instagram or Messenger could never arrive. Now those channels get an
 * audio attachment through socialSendVoice, and the words are stored.
 */
const h = vi.hoisted(() => ({
  channel: 'instagram',
  voiceCalls: [] as Array<{ mime: string }>,
  created: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async () => [{ channel: h.channel }],
    message: {
      create: async (q: { data: Record<string, unknown> }) => {
        h.created.push(q.data)
        return { id: 'row1', ...q.data }
      },
    },
    conversation: { update: async () => ({}) },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/meta/social-messaging', async (orig) => ({
  ...(await orig<typeof import('@/lib/meta/social-messaging')>()),
  loadSocialTarget: async () => ({ channel: h.channel, token: 'T', url: 'https://graph.example/messages', recipientId: 'R' }),
  socialSenderAction: async () => {},
  socialSendVoice: async (_t: unknown, _b: Buffer, mime: string) => {
    h.voiceCalls.push({ mime })
    return { messageId: 'mid.9' }
  },
}))

const { engineSendVoiceNote } = await import('./meta-send')

beforeEach(() => {
  h.voiceCalls.length = 0
  h.created.length = 0
})

const args = { accountId: 'acc', userId: 'u', conversationId: '00000000-0000-0000-0000-000000000001', contactId: 'c', audio: Buffer.from('RIFF'), mimeType: 'audio/wav', transcript: 'Dr. Anil is on Monday.' }

describe('engineSendVoiceNote on Instagram and Messenger', () => {
  for (const channel of ['instagram', 'facebook']) {
    it(`${channel}: sends an audio attachment and stores the words`, async () => {
      h.channel = channel
      const out = await engineSendVoiceNote(args)
      expect(h.voiceCalls).toEqual([{ mime: 'audio/wav' }])
      expect(out.whatsapp_message_id).toBe('mid.9')
      expect(h.created[0]).toMatchObject({ sender_type: 'bot', content_type: 'audio', content_text: args.transcript, transcript: args.transcript, message_id: 'mid.9' })
    })
  }
})

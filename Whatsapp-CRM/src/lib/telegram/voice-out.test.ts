import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): a customer who sends a voice
 * note on Telegram should hear a voice note back, as on WhatsApp.
 * engineSendVoiceNote sent Telegram the words only. Now the spoken reply
 * goes as a real Telegram voice message (sendVoice, OGG/Opus), with the
 * words kept on the stored message so staff can read what was said.
 */
const h = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; body: unknown }>,
  created: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: {
      findFirst: async () => ({ id: 'conv', telegram_business_connection_id: null, contact: { telegram_id: '777' } }),
      update: async () => ({ id: 'conv' }),
    },
    message: {
      create: async (q: { data: Record<string, unknown> }) => {
        h.created.push(q.data)
        return { id: 'row1', ...q.data }
      },
    },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('./store', async (orig) => ({
  ...(await orig<typeof import('./store')>()),
  botForAccount: async () => ({ token: 'T', id: 1 }),
}))
vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  tgCall: async (_token: string, method: string, body: unknown) => {
    h.calls.push({ method, body })
    return { message_id: 55 }
  },
}))

const { sendVoiceToTelegram } = await import('./outbound')

beforeEach(() => {
  h.calls.length = 0
  h.created.length = 0
})

describe('sendVoiceToTelegram', () => {
  it('an OGG reply goes as a real voice message, with the words stored', async () => {
    await sendVoiceToTelegram({ accountId: 'acc', conversationId: 'conv', audio: Buffer.from('OggS'), mimeType: 'audio/ogg', transcript: 'Dr. Anil is on Monday.' })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].method).toBe('sendVoice')
    const form = h.calls[0].body as FormData
    expect(form.get('chat_id')).toBe('777')
    expect(form.get('voice')).toBeInstanceOf(Blob)
    expect(h.created[0]).toMatchObject({ content_type: 'audio', content_text: 'Dr. Anil is on Monday.', transcript: 'Dr. Anil is on Monday.', message_id: 'tg:777:55' })
  })

  it('an MP3 reply goes as audio', async () => {
    await sendVoiceToTelegram({ accountId: 'acc', conversationId: 'conv', audio: Buffer.from('ID3'), mimeType: 'audio/mpeg', transcript: 'Hello' })
    expect(h.calls[0].method).toBe('sendAudio')
    expect((h.calls[0].body as FormData).get('audio')).toBeInstanceOf(Blob)
  })
})

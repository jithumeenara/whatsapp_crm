import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Security review M1 (2026-12-14): on Telegram, Instagram and Messenger a
 * customer's voice note was downloaded and sent to the paid transcription
 * model before anything asked whether that contact is blocked, and nothing
 * capped how many one chat could send. A blocked or flooding sender could
 * run up the business's AI bill. Now a blocked contact's audio is never
 * fetched, each chat gets a fixed number of transcriptions per window, and
 * the size cap is WhatsApp's own audio limit (16 MB), not 25 MB.
 */
const h = vi.hoisted(() => ({ blocked: new Set<string>(), transcribed: 0 }))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg' }) },
    message: { update: async () => ({ id: 'm1' }) },
  },
}))
vi.mock('@/lib/whatsapp/spam-guard', () => ({
  isContactBlocked: async (id: string) => ({ blocked: h.blocked.has(id) }),
}))
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({}) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/ai/transcription', () => ({
  pickTranscriptionProvider: () => ({ provider: 'gemini', entry: { api_key: 'k' } }),
  transcribeAudio: async () => { h.transcribed++; return { text: 'hello', model: 'gemini-3.5-transcribe' } },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))

const { transcribeStoredAudio, MAX_VOICE_BYTES, VOICE_PER_CHAT } = await import('./inbound-voice')

beforeEach(() => {
  h.blocked.clear()
  h.transcribed = 0
})

describe('voice notes cannot be used to spend the business\'s AI money', () => {
  it('a blocked contact\'s voice note is never downloaded or transcribed', async () => {
    h.blocked.add('c-blocked')
    let fetched = false
    const out = await transcribeStoredAudio({
      accountId: 'acc', messageId: 'm1', contactId: 'c-blocked', conversationId: 'conv-b',
      getAudio: async () => { fetched = true; return { buffer: Buffer.from('ogg'), mimeType: 'audio/ogg' } },
    })
    expect(out).toBeNull()
    expect(fetched).toBe(false)
    expect(h.transcribed).toBe(0)
  })

  it('one chat gets a fixed number of transcriptions, then stops', async () => {
    const audio = async () => ({ buffer: Buffer.from('ogg'), mimeType: 'audio/ogg' })
    for (let i = 0; i < VOICE_PER_CHAT.limit + 3; i++) {
      await transcribeStoredAudio({ accountId: 'acc', messageId: `m${i}`, contactId: 'c1', conversationId: 'conv-flood', getAudio: audio })
    }
    expect(h.transcribed).toBe(VOICE_PER_CHAT.limit)
  })

  it('another chat is not held back by the first one', async () => {
    const out = await transcribeStoredAudio({
      accountId: 'acc', messageId: 'mx', contactId: 'c2', conversationId: 'conv-other',
      getAudio: async () => ({ buffer: Buffer.from('ogg'), mimeType: 'audio/ogg' }),
    })
    expect(out).toBe('hello')
  })

  it('the size cap is WhatsApp\'s audio limit, 16 MB', () => {
    expect(MAX_VOICE_BYTES).toBe(16 * 1024 * 1024)
  })
})

describe('every channel passes who sent the voice note', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')

  it.each([
    'src/lib/telegram/inbound.ts',
    'src/app/api/instagram/webhook/route.ts',
    'src/app/api/facebook/webhook/route.ts',
  ])('%s', (file) => {
    const src = read(file)
    const call = src.slice(src.indexOf('transcribeStoredAudio({'), src.indexOf('transcribeStoredAudio({') + 400)
    expect(call).toContain('contactId')
    expect(call).toContain('conversationId')
  })
})

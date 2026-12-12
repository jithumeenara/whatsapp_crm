import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-12): a voice note on Instagram,
 * Messenger or Telegram got no answer — only WhatsApp transcribed customer
 * voice notes. One shared path now transcribes any channel's audio, stores
 * the words on the message, records the cost, and never throws.
 * Audio links from a webhook are fetched only from Meta's own CDN hosts.
 */
const updates: Array<Record<string, unknown>> = []
const usage: Array<Record<string, unknown>> = []
let hasKey = true
let transcribeFails = false

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg' }) },
    message: {
      update: async (q: Record<string, unknown>) => { updates.push(q); return { id: 'm1' } },
    },
  },
}))
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({}) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/ai/transcription', () => ({
  pickTranscriptionProvider: () => (hasKey ? { provider: 'gemini', entry: { api_key: 'k' } } : null),
  transcribeAudio: async () => {
    if (transcribeFails) throw new Error('model down')
    return { text: 'urology doctor evide', model: 'gemini-3.5-transcribe' }
  },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async (u: Record<string, unknown>) => { usage.push(u) } }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))

const { transcribeStoredAudio, isMetaCdnUrl } = await import('./inbound-voice')
const audio = async () => ({ buffer: Buffer.from('ogg'), mimeType: 'audio/ogg' })

beforeEach(() => {
  updates.length = 0
  usage.length = 0
  hasKey = true
  transcribeFails = false
})

describe('transcribeStoredAudio', () => {
  it('stores the words on the message and returns them', async () => {
    const out = await transcribeStoredAudio({ accountId: 'acc', messageId: 'm1', getAudio: audio })
    expect(out).toBe('urology doctor evide')
    expect(updates[0]).toMatchObject({ where: { id: 'm1' }, data: { transcript: 'urology doctor evide', content_text: 'urology doctor evide' } })
    expect(usage[0]).toMatchObject({ accountId: 'acc', feature: 'transcription' })
  })

  it('no transcription key: nothing fetched, null', async () => {
    hasKey = false
    let fetched = false
    const out = await transcribeStoredAudio({ accountId: 'acc', messageId: 'm1', getAudio: async () => { fetched = true; return audio() } })
    expect(out).toBeNull()
    expect(fetched).toBe(false)
  })

  it('a failure is logged as usage and returns null, never throws', async () => {
    transcribeFails = true
    await expect(transcribeStoredAudio({ accountId: 'acc', messageId: 'm1', getAudio: audio })).resolves.toBeNull()
    expect(usage[0]).toMatchObject({ status: 'error' })
    expect(updates).toHaveLength(0)
  })
})

describe('isMetaCdnUrl', () => {
  it("accepts Meta's CDN hosts over https", () => {
    expect(isMetaCdnUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1')).toBe(true)
    expect(isMetaCdnUrl('https://scontent.xx.fbcdn.net/v/t1/audio.mp4')).toBe(true)
    expect(isMetaCdnUrl('https://scontent.cdninstagram.com/a.mp4')).toBe(true)
  })

  it('refuses anything else', () => {
    expect(isMetaCdnUrl('http://lookaside.fbsbx.com/x')).toBe(false)
    expect(isMetaCdnUrl('https://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isMetaCdnUrl('https://fbcdn.net.evil.com/a')).toBe(false)
    expect(isMetaCdnUrl('https://evilfbcdn.net/a')).toBe(false)
    expect(isMetaCdnUrl('not a url')).toBe(false)
  })
})

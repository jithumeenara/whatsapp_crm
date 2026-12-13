import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): a voice reply for Instagram or
 * Messenger must be made as WAV — Meta does not take OGG/Opus or MP3 there
 * (docs: aac, m4a, wav, mp4). speak() is asked for 'wav' and both engines
 * must honour it.
 */
const h = vi.hoisted(() => ({
  cloudArgs: [] as Array<Record<string, unknown>>,
  geminiArgs: [] as Array<Record<string, unknown>>,
  hasCloud: true,
}))

vi.mock('./tts-credentials', () => ({
  resolveTtsCredentials: async () => (h.hasCloud ? { account: { client_email: 'x' }, source: 'account' } : { account: null, source: 'none' }),
}))
vi.mock('./usage', () => ({ recordAiUsage: async () => {}, estimateCloudTtsCostUsd: () => 0 }))
vi.mock('./cloud-tts', () => ({
  detectSpeechLanguage: () => 'en-IN',
  synthesizeWithCloudTts: async (args: Record<string, unknown>) => {
    h.cloudArgs.push(args)
    return { buffer: Buffer.from('RIFF'), mimeType: args.encoding === 'LINEAR16' ? 'audio/wav' : 'audio/ogg', voiceUsed: 'v', languageCode: 'en-IN' }
  },
}))
vi.mock('./tts', () => ({
  stripForSpeech: (t: string) => t,
  synthesizeSpeech: async (args: Record<string, unknown>) => {
    h.geminiArgs.push(args)
    return { buffer: Buffer.from('RIFF'), mimeType: args.format === 'wav' ? 'audio/wav' : 'audio/mpeg', durationSec: 1 }
  },
}))

const { speak } = await import('./speech')

beforeEach(() => {
  h.cloudArgs.length = 0
  h.geminiArgs.length = 0
})

describe('speak() for Instagram / Messenger', () => {
  it('Cloud TTS is asked for LINEAR16 (WAV) when wav is wanted', async () => {
    h.hasCloud = true
    const out = await speak({ text: 'Hello', accountId: 'acc', format: 'wav' })
    expect(h.cloudArgs[0].encoding).toBe('LINEAR16')
    expect(out.mimeType).toBe('audio/wav')
  })

  it('the Gemini fallback is asked for wav too', async () => {
    h.hasCloud = false
    const out = await speak({ text: 'Hello', accountId: 'acc', geminiApiKey: 'k', format: 'wav' })
    expect(h.geminiArgs[0].format).toBe('wav')
    expect(out.mimeType).toBe('audio/wav')
  })

  it('WhatsApp is unchanged: no format means the engine default', async () => {
    h.hasCloud = true
    await speak({ text: 'Hello', accountId: 'acc' })
    expect(h.cloudArgs[0].encoding).toBeUndefined()
  })
})

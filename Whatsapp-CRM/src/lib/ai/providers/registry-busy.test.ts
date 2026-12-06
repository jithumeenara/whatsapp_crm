import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (Hospital log, 2026-12-06): Google answered "503 UNAVAILABLE — This
 * model is currently experiencing high demand" for gemini-3.6-flash, the
 * reply failed and the chat was handed off (generation_failed). A busy model
 * was treated as a permanent error, so nothing tried again. A busy Gemini
 * model is temporary: it falls over to the fallback provider, and with none
 * set, to one other Gemini model on the same key.
 */

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))

import { geminiAdapter } from './gemini'
import { generateAiReplyWithFallback } from './registry'

const busy = () => new Error('[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent: [503 UNAVAILABLE] This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.')

const config = (fallback: string | null = null) => ({
  active_provider: 'gemini',
  fallback_provider: fallback,
  provider_keys: { gemini: { api_key: 'k', model: 'gemini-3.6-flash' } },
  temperature: 0.4,
  max_tokens: 500,
})

const calls: string[] = []
beforeEach(() => {
  calls.length = 0
  vi.restoreAllMocks()
})

describe('a busy Gemini model', () => {
  it('is classified as temporary', () => {
    expect(geminiAdapter.classifyError(busy()).retryable).toBe(true)
  })

  it('with no fallback provider, the reply is tried once on another Gemini model and succeeds', async () => {
    vi.spyOn(geminiAdapter, 'generateReply').mockImplementation(async (args) => {
      calls.push(args.model)
      if (args.model === 'gemini-3.6-flash') throw busy()
      return { text: 'Hello from the backup model', truncated: false }
    })
    const r = await generateAiReplyWithFallback(config(), 'sys', 'hi')
    expect(r.reply).toBe('Hello from the backup model')
    expect(calls).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash'])
    expect(r.usedModel).toBe('gemini-3.5-flash')
  })

  it('a real error (bad key) is not retried on another model', async () => {
    vi.spyOn(geminiAdapter, 'generateReply').mockImplementation(async (args) => {
      calls.push(args.model)
      throw new Error('API key not valid. API_KEY_INVALID')
    })
    await expect(generateAiReplyWithFallback(config(), 'sys', 'hi')).rejects.toThrow(/Invalid API key/)
    expect(calls).toEqual(['gemini-3.6-flash'])
  })
})

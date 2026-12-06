import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (Hospital, 2026-12-06): "Pediatrician on Wednesday?" — Test AI
 * answered with the three doctors and their times, but the real WhatsApp
 * customer got "we will confirm with the team". The log showed why: the
 * table search ran and found the doctors, then the next model call timed
 * out (504 DEADLINE_EXCEEDED), and the plain fallback answered without
 * what the search had already found — tables are not in its prompt.
 * What the tools found must survive into the fallback.
 */

const generateContent = vi.fn()
vi.mock('@/lib/ai/genai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent }
    }
  },
}))

const fallback = vi.fn()
vi.mock('./providers/registry', () => ({
  generateAiReplyWithFallback: (...a: unknown[]) => fallback(...a),
  getProviderKeys: () => ({ gemini: { api_key: 'enc', model: 'gemini-3.6-flash' } }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'key' }))

const found = {
  kind: 'records',
  table: 'Doctors',
  matched: 1,
  shown: 1,
  records: [{ line: '*Dr. Amalu M Babu*\nPaediatrician\nWEDNESDAY: 08:30 AM TO 04:00 PM', raw: 'Name: Dr. Amalu M Babu' }],
  list: '- *Dr. Amalu M Babu*\nPaediatrician\nWEDNESDAY: 08:30 AM TO 04:00 PM',
  how_to_show: 'Write [[records]] on its own line.',
}
vi.mock('./customer-tools', () => ({
  customerToolDeclarations: () => [],
  runCustomerTool: async () => found,
}))

const { generateCustomerReply } = await import('./customer-agent')

const aiConfig = {
  active_provider: 'gemini',
  fallback_provider: null,
  provider_keys: {},
  temperature: 1,
  max_tokens: 1024,
}

beforeEach(() => {
  generateContent.mockReset()
  fallback.mockReset()
  fallback.mockResolvedValue({ reply: 'ok', usedProvider: 'gemini', usedFallback: false, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } })
})

describe('the tool path fails after a search found rows', () => {
  it('the fallback is given what the search found, and reports it as used', async () => {
    generateContent
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'search_records', args: { table: 'Doctors' } }],
          candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'search_records', args: {} } }] } }],
          usageMetadata: {},
        },
      })
      .mockRejectedValueOnce(new Error('[504 DEADLINE_EXCEEDED] Deadline expired before operation could complete.'))

    const out = await generateCustomerReply({
      aiConfig,
      systemPrompt: 'You are the hospital assistant.',
      userMessage: 'Pediatrician on Wednesday?',
      conversationHistory: [],
      toolContext: {} as never,
    })

    const prompt = fallback.mock.calls[0][1] as string
    expect(prompt).toContain('Dr. Amalu M Babu')
    expect(prompt).toContain('WEDNESDAY: 08:30 AM TO 04:00 PM')
    expect(out.toolsUsed).toEqual(['search_records'])
    expect(out.toolOutputs).toEqual([JSON.stringify(found)])
  })

  it('a failure before any tool ran falls back exactly as before', async () => {
    generateContent.mockRejectedValueOnce(new Error('[504 DEADLINE_EXCEEDED]'))
    const out = await generateCustomerReply({
      aiConfig,
      systemPrompt: 'You are the hospital assistant.',
      userMessage: 'hi',
      conversationHistory: [],
      toolContext: {} as never,
    })
    expect(fallback.mock.calls[0][1]).toBe('You are the hospital assistant.')
    expect(out.toolsUsed).toEqual([])
    expect(out.toolOutputs).toEqual([])
  })
})

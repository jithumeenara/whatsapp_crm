import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Rebuild plan, phase 0 (2026-12-21): Gemini sometimes answers a turn
 * with finishReason MALFORMED_FUNCTION_CALL — it tried to call a tool and
 * produced arguments it could not parse. No call and no text come back.
 * That turn used to end the reply empty, so a person took over at once.
 * It is now tried once more with a note; only a second failure hands over.
 */

const generateContent = vi.fn()
vi.mock('@/lib/ai/genai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent }
    }
  },
}))
vi.mock('./providers/registry', () => ({
  generateAiReplyWithFallback: vi.fn(),
  getProviderKeys: () => ({ gemini: { api_key: 'enc', model: 'gemini-3.6-flash' } }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'key' }))
const runCustomerTool = vi.fn(async () => ({ kind: 'records', list: '- Dr. Asha (General Medicine)' }))
vi.mock('./customer-tools', () => ({
  customerToolDeclarations: () => [],
  runCustomerTool: (...a: unknown[]) => (runCustomerTool as (...x: unknown[]) => unknown)(...a),
}))

const { generateCustomerReply } = await import('./customer-agent')


const text = (t: string) => ({
  response: {
    functionCalls: () => undefined,
    text: () => t,
    candidates: [{ content: { role: 'model', parts: [{ text: t }] }, finishReason: 'STOP' }],
    usageMetadata: {},
  },
})
const call = {
  response: {
    functionCalls: () => [{ name: 'search_records', args: { table: 'Doctors' } }],
    candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'search_records', args: {} } }] } }],
    usageMetadata: {},
  },
}

const aiConfig = { active_provider: 'gemini', fallback_provider: null, provider_keys: {}, temperature: 1, max_tokens: 1024 }
const ask = () =>
  generateCustomerReply({
    aiConfig,
    systemPrompt: 'You are the hospital assistant.',
    userMessage: 'Why neurology for a small headache?',
    conversationHistory: [],
    toolContext: {} as never,
  })

const malformed = {
  response: {
    functionCalls: () => undefined,
    text: () => '',
    candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'Malformed function call: search_records' }],
    usageMetadata: {},
  },
}

beforeEach(() => {
  generateContent.mockReset()
  runCustomerTool.mockClear()
})

describe('a malformed function call', () => {
  it('is tried once more, and the second try answers', async () => {
    generateContent
      .mockResolvedValueOnce(malformed)
      .mockResolvedValueOnce(call)
      .mockResolvedValueOnce(text('Dr. Asha in General Medicine can see you first.'))
    const out = await ask()
    expect(runCustomerTool).toHaveBeenCalledTimes(1)
    expect(out.reply).toBe('Dr. Asha in General Medicine can see you first.')
    const retried = generateContent.mock.calls[1][0].contents
    expect(JSON.stringify(retried)).toMatch(/SYSTEM NOTE/)
  })

  it('twice in a row: only one retry, then an empty reply (a person takes over)', async () => {
    generateContent.mockResolvedValue(malformed)
    const out = await ask()
    expect(generateContent).toHaveBeenCalledTimes(2)
    expect(out.reply).toBe('')
  })
})

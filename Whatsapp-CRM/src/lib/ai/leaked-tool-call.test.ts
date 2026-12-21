import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (SP Fort Hospital, 2026-12-20): an angry customer asked why a
 * headache needed a neurologist. The model wrote its table search as
 * plain text instead of making the call, and the customer received:
 *
 *   default_api:search_records{filters:[{column:Specilaity,match:contains,
 *   value:General Medicine}],table:SPFortDoctorsListTiming-IW-Sheet1}
 *
 * A call written as text must never reach a customer. The model is asked
 * once to make the call properly, and if it still writes it as text, the
 * text is removed (an empty reply goes to a person, not to the customer).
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
const { scanActionTokens } = await import('./action-tokens')

const LEAK =
  'default_api:search_records{filters:[{column:Specilaity,match:contains,value:General Medicine}],table:SPFortDoctorsListTiming-IW-Sheet1}'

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

beforeEach(() => {
  generateContent.mockReset()
  runCustomerTool.mockClear()
})

describe('a tool call written as text', () => {
  it('is sent back to the model once, which then makes the real call and answers', async () => {
    generateContent
      .mockResolvedValueOnce(text(LEAK))
      .mockResolvedValueOnce(call)
      .mockResolvedValueOnce(text('Dr. Asha in General Medicine can see you first.'))
    const out = await ask()
    expect(runCustomerTool).toHaveBeenCalledTimes(1)
    expect(out.reply).toBe('Dr. Asha in General Medicine can see you first.')
  })

  it('never reaches the customer, even if the model writes it as text again', async () => {
    generateContent.mockResolvedValue(text(LEAK))
    const out = await ask()
    expect(out.reply).not.toMatch(/default_api|search_records/)
  })

  it('leaves nothing to send → a person takes over, the customer is not left in silence', async () => {
    // Security review: an empty reply went to engineSendText(''), which
    // Meta rejects; the run ended "failed" with no handover and no alert.
    const { decideTurn } = await import('./customer-pipeline')
    expect(decideTurn({ validation: null, modelAskedForHuman: false, reply: '' })).toMatchObject({ action: 'handoff', reason: 'generation_failed' })
    expect(decideTurn({ validation: null, modelAskedForHuman: false, reply: '  \n ' })).toMatchObject({ action: 'handoff' })
    // A chatbot that already took over has nothing more to say: not a failure.
    expect(decideTurn({ validation: null, modelAskedForHuman: false, reply: '', handedToChatbot: true })).toMatchObject({ action: 'reply' })
  }, 180_000)

  it('is removed by the final reply clean-up, with the rest of the reply kept', () => {
    expect(scanActionTokens(`Let me check.\n${LEAK}`).cleanedText).toBe('Let me check.')
    expect(scanActionTokens('print(default_api.search_records(table="Doctors"))').cleanedText).toBe('')
    expect(scanActionTokens('```tool_code\nsearch_records(table="Doctors")\n```').cleanedText).toBe('')
    // Without the default_api prefix, as Gemini also writes it.
    expect(scanActionTokens('search_records{table:Doctors}').cleanedText).toBe('')
    expect(scanActionTokens('Let me check.\ncall:book_appointment{date:"2026-12-21"}').cleanedText).toBe('Let me check.')
    // Ordinary replies are untouched.
    expect(scanActionTokens('Our OP is open {Mon–Sat}.').cleanedText).toBe('Our OP is open {Mon–Sat}.')
    expect(scanActionTokens('Use code new_year (valid till Jan).').cleanedText).toBe('Use code new_year (valid till Jan).')
  })
})

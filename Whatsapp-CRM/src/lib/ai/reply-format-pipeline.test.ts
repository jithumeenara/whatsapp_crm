import { describe, it, expect, vi } from 'vitest'

/** The owner's reply length and tone reach the customer AI's prompt, last. */

const h = vi.hoisted(() => ({ format: null as null | { length: string; tone: string; emoji: string }, fail: false }))

vi.mock('./reply-format', async (orig) => {
  const real = await orig<typeof import('./reply-format')>()
  return {
    ...real,
    replyFormatFor: async () => {
      if (h.fail) throw new Error('db down')
      return h.format ?? real.DEFAULT_REPLY_FORMAT
    },
  }
})

import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'
import { WHATSAPP_REPLY_STYLE } from '@/lib/whatsapp/markdown-to-whatsapp'

const base = {
  aiConfig: {
    ai_auto_reply_enabled: true,
    active_provider: 'gemini',
    system_prompt: 'You are the assistant for a shop.',
    reply_language: null,
  } as unknown as CustomerAiConfig,
  accountId: 'acc-1',
  contactId: null,
  customerMessage: 'What are your timings?',
  selected: { qaPairs: [], documentChunks: [], confidence: 0 },
  toolsAvailable: false,
}

describe('reply format in the customer prompt', () => {
  it('nothing set: the prompt carries the usual format block', async () => {
    h.format = null
    const { systemPrompt } = await buildCustomerSystemPrompt(base as never)
    expect(systemPrompt).toContain(WHATSAPP_REPLY_STYLE)
  })

  it('short + formal + no emoji: those lines are in the prompt', async () => {
    h.format = { length: 'short', tone: 'formal', emoji: 'none' }
    const { systemPrompt } = await buildCustomerSystemPrompt(base as never)
    expect(systemPrompt).toMatch(/one or two sentences/)
    expect(systemPrompt).toMatch(/respectful/)
    expect(systemPrompt).toMatch(/no emoji/)
    expect(systemPrompt).not.toMatch(/Two or three sentences is usually enough/)
  })

  it('a failed settings read never breaks the reply; defaults are used', async () => {
    h.fail = true
    const { systemPrompt } = await buildCustomerSystemPrompt(base as never)
    expect(systemPrompt).toContain(WHATSAPP_REPLY_STYLE)
    h.fail = false
  })
})

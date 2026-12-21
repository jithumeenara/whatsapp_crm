import { describe, it, expect } from 'vitest'
import { buildCustomerSystemPrompt } from './customer-pipeline'
import type { CustomerAiConfig } from './customer-pipeline'

/**
 * Hospital, 2026-12-20: once a chat had been handed to the team (status
 * Pending, nobody had replied yet), every reply ended with "a
 * representative from our team will contact you shortly". The
 * awaiting-human rule told the model to add that line after each answer.
 * The customer was already told once, at the handover; repeating it on
 * every message reads like a broken bot, and every repeat pages the team
 * again (promise-person.ts).
 */

const aiConfig = {
  ai_auto_reply_enabled: true,
  active_provider: 'gemini',
  system_prompt: 'You are the front desk of a hospital.',
  reply_language: null,
} as unknown as CustomerAiConfig

const base = {
  aiConfig,
  accountId: 'acc-1',
  contactId: 'contact-1',
  customerMessage: 'Which orthopaedic doctors are there?',
  selected: { qaPairs: [], documentChunks: [], confidence: 0 },
  toolsAvailable: false,
  awaitingHuman: true,
}

describe('awaiting a colleague: the promise is said once, not on every reply', () => {
  it('does not tell the model to add "a colleague will be in touch" after each answer', async () => {
    const { systemPrompt } = await buildCustomerSystemPrompt(base as never)
    expect(systemPrompt).not.toMatch(/then add one short line that a colleague will be in touch/i)
    expect(systemPrompt).not.toMatch(/briefly, and confirm that a colleague will be in touch/i)
  })

  it('tells the model not to repeat the promise unless the customer asks about it', async () => {
    const { systemPrompt } = await buildCustomerSystemPrompt(base as never)
    expect(systemPrompt).toMatch(/Do not repeat that promise/i)
    expect(systemPrompt).toMatch(/only if they ask when or whether someone will contact them/i)
  })
})

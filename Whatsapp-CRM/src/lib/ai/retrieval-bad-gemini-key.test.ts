import { describe, expect, it, vi } from 'vitest'

// Bug: retrieveForMessage decrypted the stored Gemini key without a guard.
// A key that no longer decrypts (a restored backup, a rotated
// ENCRYPTION_KEY, a damaged row) threw out of the knowledge search, so
// every customer question on an account whose chat provider is Claude or
// OpenAI got no reply at all, instead of falling back to word search.

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('./knowledge-store', () => ({
  loadKnowledge: vi.fn(async () => ({
    version: 1,
    qaPairs: [{ id: 'q1', question: 'What are the clinic timings?', answer: 'We are open 9 am to 5 pm.' }],
    documents: [],
  })),
}))
vi.mock('./retrieval-settings', () => ({ retrievalSettingsFor: vi.fn(async () => ({ rerank: false })) }))

import { retrieveForMessage } from './customer-pipeline'

const aiConfig = {
  id: 'cfg-1',
  knowledge_base_enabled: true,
  retrieval_mode: 'auto',
  max_context_results: 3,
  confidence_threshold: 0,
  // Three parts with a 1-byte IV: decrypt() throws on this.
  provider_keys: { gemini: { api_key: 'aa:bb:cc', model: 'gemini-3.5-flash' } },
} as unknown as Parameters<typeof retrieveForMessage>[0]['aiConfig']

describe('knowledge search with a Gemini key that no longer decrypts', () => {
  it('falls back to word search instead of throwing', async () => {
    const found = await retrieveForMessage({ aiConfig, accountId: 'acc-1', customerMessage: 'clinic timings please' })
    expect(found.qaPairs.map((q) => q.id)).toContain('q1')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * RAG plan Phase C (context caching) is "only if measured worthwhile", and it
 * could not be measured: Google tells us, per call, how many input tokens it
 * reused from its cache (cachedContentTokenCount), the cost estimate used it,
 * and then it was thrown away. Each call now saves it (migration 241), with
 * plain SQL so a server that has not run the migration still records usage.
 */

const h = vi.hoisted(() => ({
  created: [] as Array<Record<string, unknown>>,
  executed: [] as Array<{ sql: string; values: unknown[] }>,
  executeFails: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiUsageEvent: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        h.created.push(data)
        return Promise.resolve({ id: 'ev-1' })
      },
    },
    conversation: { findFirst: () => Promise.resolve(null) },
    $executeRaw: (sql: { strings?: string[]; values?: unknown[] }) => {
      if (h.executeFails) return Promise.reject(new Error('column "cached_input_tokens" does not exist'))
      h.executed.push({ sql: (sql.strings ?? []).join('?'), values: sql.values ?? [] })
      return Promise.resolve(1)
    },
  },
}))

import { recordAiUsage } from './usage'

const call = { accountId: 'acc-A', model: 'gemini-3.6-flash', feature: 'chat_customer' as const }

beforeEach(() => {
  h.created = []
  h.executed = []
  h.executeFails = false
})

describe('recordAiUsage: cached input tokens', () => {
  it('saves how many input tokens were reused, on this account\'s row only', async () => {
    await recordAiUsage({ ...call, tokens: { inputTokens: 4000, outputTokens: 100, cachedInputTokens: 3000 } })
    expect(h.executed).toHaveLength(1)
    expect(h.executed[0].sql).toContain('cached_input_tokens')
    expect(h.executed[0].values).toEqual(expect.arrayContaining([3000, 'ev-1', 'acc-A']))
  })

  it('saves 0 when nothing was reused, so "none" differs from "not known"', async () => {
    await recordAiUsage({ ...call, tokens: { inputTokens: 4000, outputTokens: 100 }, provider: 'gemini' })
    expect(h.executed).toHaveLength(1)
    expect(h.executed[0].values).toEqual(expect.arrayContaining([0, 'ev-1', 'acc-A']))
  })

  it('writes nothing extra for a call with no input tokens (embeddings, TTS)', async () => {
    await recordAiUsage({ ...call, feature: 'embedding', tokens: { inputTokens: 0, outputTokens: 0 } })
    expect(h.executed).toHaveLength(0)
  })

  it('a server without migration 241 still records the call', async () => {
    h.executeFails = true
    await expect(recordAiUsage({ ...call, tokens: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5 } })).resolves.toBeUndefined()
    expect(h.created).toHaveLength(1)
  })
})

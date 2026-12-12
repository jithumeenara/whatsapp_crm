import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ sql: [] as string[] }))
vi.mock('@/lib/db', () => ({
  prisma: { $executeRaw: async (q: { strings: string[] }) => { h.sql.push(q.strings.join('?')); return 1 } },
}))

import { queueOwnerAnswerSuggestion } from './owner-suggestion'

describe('queueOwnerAnswerSuggestion', () => {
  it('marks the row as the owner\'s answer so the review list can tell it from an AI draft', async () => {
    const a = { accountId: 'a', question: 'q', answer: 'x', userId: 'u' }
    await queueOwnerAnswerSuggestion({ ...a, conversationId: 'c' })
    await queueOwnerAnswerSuggestion({ ...a, conversationId: null })
    expect(h.sql).toHaveLength(2)
    for (const s of h.sql) expect(s).toContain("'owner_answer'")
  })
})

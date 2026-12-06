import { beforeEach, describe, expect, it, vi } from 'vitest'

// Deploy order: the code can reach a server before migration 215 added
// ai_knowledge_items.last_change. The Knowledge list must still load (without
// the "last changed" note) instead of failing for every row.

const h = vi.hoisted(() => ({
  selects: [] as Array<Record<string, unknown>>,
  lastChangeMissing: false,
  allFail: false,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc', userId: 'me', role: 'viewer' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/web-extract', () => ({ fetchPageText: async () => ({ text: '' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('@/lib/ai/google-sheet', () => ({ fetchSheetForAccount: async () => ({}), serializeSheet: () => '' }))
vi.mock('@/lib/ai/sheet-rows', () => ({ saveSheetSync: async () => ({ summary: null }) }))
vi.mock('@/lib/ai/data-store-source', () => ({ serializeDataTable: async () => ({ text: '' }) }))
vi.mock('@/lib/ai/chatbot-source', () => ({ serializeChatbot: async () => ({ text: '' }) }))
vi.mock('@/lib/data-store/people-tables', () => ({
  looksLikeContactList: () => false,
  peopleTableIds: async () => new Set<string>(),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findMany: async ({ select }: { select: Record<string, unknown> }) => {
        h.selects.push(select)
        if (h.allFail) throw new Error('database down')
        if (h.lastChangeMissing && select.last_change) throw new Error('The column `ai_knowledge_items.last_change` does not exist in the current database.')
        const row: Record<string, unknown> = { id: 'K1', kind: 'text', name: 'Fees', status: 'trained' }
        if (select.last_change) row.last_change = { at: '2026-12-01T00:00:00.000Z', summary: '2 rows added' }
        return [row]
      },
      count: async () => 1,
      groupBy: async () => [{ status: 'trained', _count: { _all: 1 } }],
    },
  },
}))

import { GET } from './route'

const list = () => GET(new Request('http://x/api/ai-knowledge?limit=10'))

beforeEach(() => {
  h.selects = []
  h.lastChangeMissing = false
  h.allFail = false
})

describe('GET /api/ai-knowledge', () => {
  it('returns last_change when the column exists', async () => {
    const body = await (await list()).json()
    expect(body.items[0].last_change).toEqual({ at: '2026-12-01T00:00:00.000Z', summary: '2 rows added' })
    expect(h.selects).toHaveLength(1)
  })

  it('still lists the entries when last_change is missing (migration 215 not run)', async () => {
    h.lastChangeMissing = true
    const res = await list()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(['K1'])
    expect(body.items[0]).not.toHaveProperty('last_change')
    expect(body.total).toBe(1)
    // Tried with the column, then without.
    expect(h.selects.map((s) => Boolean(s.last_change))).toEqual([true, false])
  })

  it('a real database failure is not hidden: it still errors', async () => {
    h.allFail = true
    await expect(list()).rejects.toThrow('database down')
  })
})

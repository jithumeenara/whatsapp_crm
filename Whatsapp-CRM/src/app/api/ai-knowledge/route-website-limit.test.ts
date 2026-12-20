import { beforeEach, describe, expect, it, vi } from 'vitest'

// Adding a website page makes this server fetch it (and a scanned PDF can be
// read by Gemini at the account's cost). "Whole website" adds up to 50 in a
// row, so website adds have a per-account limit that one full run still fits.

const h = vi.hoisted(() => ({ fetched: 0, created: 0 }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc-limit', userId: 'me', role: 'admin' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/web-extract', () => ({
  fetchPageText: async (url: string) => { h.fetched += 1; return { url, title: 'Page', text: 'Some text' } },
}))
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('@/lib/ai/google-sheet', () => ({ fetchSheetForAccount: async () => ({}), serializeSheet: () => '' }))
vi.mock('@/lib/ai/sheet-rows', () => ({ saveSheetSync: async () => ({ summary: null }) }))
vi.mock('@/lib/ai/data-store-source', () => ({ serializeDataTable: async () => ({ text: '' }) }))
vi.mock('@/lib/ai/chatbot-source', () => ({ serializeChatbot: async () => ({ text: '' }) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/data-store/people-tables', () => ({
  looksLikeContactList: () => false,
  peopleTableIds: async () => new Set<string>(),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg', provider_keys: {} }), findFirst: async () => ({ id: 'cfg' }) },
    aiKnowledgeItem: {
      create: async ({ data }: { data: Record<string, unknown> }) => { h.created += 1; return { id: `K${h.created}`, ...data } },
    },
  },
}))

import { POST } from './route'

const add = (n: number) =>
  POST(new Request('http://x/api/ai-knowledge', {
    method: 'POST',
    body: JSON.stringify({ kind: 'website', source_url: `https://shop.com/p${n}` }),
  }))

beforeEach(() => { h.fetched = 0; h.created = 0 })

describe('POST /api/ai-knowledge, kind website: rate limit', () => {
  it('a full 50-page run fits; past the limit the page is not fetched and a 429 comes back', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 61; i++) statuses.push((await add(i)).status)
    expect(statuses.slice(0, 60).every((s) => s === 201)).toBe(true)
    expect(statuses[60]).toBe(429)
    expect(h.fetched).toBe(60)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug #9: changing "What this is for" on a connected table or sheet only
// marked the entry pending; the text the model reads (which carries that
// purpose as its header) was rewritten by Re-sync or the 55-minute sweep.
// Now the entry is re-serialized with the new purpose in the same save.

const h = vi.hoisted(() => ({
  existing: { id: 'K1', account_id: 'acc', ai_config_id: 'cfg', kind: 'database', name: 'Fees', description: 'old purpose', status: 'trained', source_url: null, source_ref: 'T1', content: 'old text' } as Record<string, unknown>,
  updates: [] as Array<Record<string, unknown>>,
  serializeCalls: [] as Array<[string, string, string | null | undefined]>,
  sheetFails: false,
  saved: [] as Array<{ accountId: string; itemId: string }>,
  saveFails: false,
  saveSummary: null as string | null,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc', userId: 'me', role: 'admin' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/web-extract', () => ({ fetchPageText: async () => ({ text: 'page' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('@/lib/ai/google-sheet', () => ({
  fetchSheetForAccount: async () => {
    if (h.sheetFails) throw new Error('Google is down')
    return { title: 't', headers: ['A'], rows: [['1']], truncated: false }
  },
  serializeSheet: (_s: unknown, d: string | null | undefined) => `SHEET[${d ?? ''}]`,
}))
vi.mock('@/lib/ai/sheet-rows', () => ({
  saveSheetSync: async (a: { accountId: string; itemId: string }) => {
    h.saved.push(a)
    if (h.saveFails) throw new Error('relation "ai_knowledge_sheet_rows" does not exist')
    return { summary: h.saveSummary }
  },
}))
vi.mock('@/lib/ai/data-store-source', () => ({
  serializeDataTable: async (a: string, t: string, d: string | null | undefined) => {
    h.serializeCalls.push([a, t, d])
    return { text: `TABLE[${d ?? ''}]` }
  },
}))
vi.mock('@/lib/ai/chatbot-source', () => ({ serializeChatbot: async (_a: string, _r: string, d: string | null | undefined) => ({ text: `BOT[${d ?? ''}]` }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findFirst: async ({ where }: { where: { id: string; account_id: string } }) =>
        where.account_id === 'acc' && where.id === 'K1' ? h.existing : null,
      update: async ({ data }: { data: Record<string, unknown> }) => { h.updates.push(data); return { ...h.existing, ...data } },
    },
  },
}))

import { GET, PATCH } from './route'

const patch = (body: unknown) =>
  PATCH(new Request('http://x/api/ai-knowledge/K1', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'K1' }) })

beforeEach(() => {
  h.existing = { id: 'K1', account_id: 'acc', ai_config_id: 'cfg', kind: 'database', name: 'Fees', description: 'old purpose', status: 'trained', source_url: null, source_ref: 'T1', content: 'old text' }
  h.updates = []
  h.serializeCalls = []
  h.sheetFails = false
  h.saved = []
  h.saveFails = false
  h.saveSummary = null
})

describe('PATCH changing the purpose of a connected entry', () => {
  it('re-serializes a table entry with the new purpose straight away', async () => {
    const res = await patch({ description: 'Fees for 2026' })
    expect(res.status).toBe(200)
    expect(h.serializeCalls).toEqual([['acc', 'T1', 'Fees for 2026']])
    expect(h.updates[0]).toMatchObject({ content: 'TABLE[Fees for 2026]', status: 'pending', description: 'Fees for 2026' })
  })

  it('does the same for a chatbot entry', async () => {
    h.existing = { ...h.existing, kind: 'chatbot' }
    await patch({ description: 'Bot purpose' })
    expect(h.updates[0]).toMatchObject({ content: 'BOT[Bot purpose]' })
  })

  it('does the same for a sheet entry', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    await patch({ description: 'Seats' })
    expect(h.updates[0]).toMatchObject({ content: 'SHEET[Seats]', status: 'pending' })
  })

  it('a sheet that was read again also has its rows saved (exact search keeps working)', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    h.saveSummary = '2 rows added'
    await patch({ description: 'Seats' })
    expect(h.saved).toHaveLength(1)
    expect(h.saved[0]).toMatchObject({ accountId: 'acc', itemId: 'K1' })
    // A row change since the last read is noted, as a re-sync would.
    expect(h.updates[0]).toMatchObject({ last_change: { summary: '2 rows added' } })
  })

  it('a missing rows table (migration 215 not run) does not fail the purpose change', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    h.saveFails = true
    const res = await patch({ description: 'Seats' })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({ content: 'SHEET[Seats]', status: 'pending', description: 'Seats' })
  })

  it('a table entry does not touch the sheet rows', async () => {
    await patch({ description: 'Fees for 2026' })
    expect(h.saved).toEqual([])
  })

  it('still saves the purpose when the sheet cannot be read right now', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    h.sheetFails = true
    const res = await patch({ description: 'Seats' })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({ description: 'Seats', status: 'pending' })
    expect(h.updates[0]).not.toHaveProperty('content')
  })

  it('leaves the text alone when the purpose did not change', async () => {
    await patch({ description: 'old purpose', priority: 3 })
    expect(h.serializeCalls).toHaveLength(0)
    expect(h.updates[0]).not.toHaveProperty('content')
  })

  it('leaves a typed text entry alone (it has no source to re-read)', async () => {
    h.existing = { ...h.existing, kind: 'text', source_ref: null }
    await patch({ description: 'New purpose' })
    expect(h.updates[0]).not.toHaveProperty('content')
  })
})

describe('GET shows what the last sync changed', () => {
  it('returns last_change and last_synced_at on the entry', async () => {
    h.existing = { ...h.existing, last_change: { at: '2026-12-01T00:00:00.000Z', summary: '2 rows added' }, last_synced_at: '2026-12-01T00:00:00.000Z' }
    const res = await GET(new Request('http://x/api/ai-knowledge/K1'), { params: Promise.resolve({ id: 'K1' }) })
    const { item } = await res.json()
    expect(item.last_change).toEqual({ at: '2026-12-01T00:00:00.000Z', summary: '2 rows added' })
    expect(item.last_synced_at).toBeTruthy()
  })
})

describe('PATCH re-sync records what changed', () => {
  it('a sheet re-sync that changes the text stores a change summary', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    await patch({ resync: true })
    expect(h.updates[0]).toMatchObject({ content: 'SHEET[old purpose]', last_change: { summary: 'Content changed.' } })
  })

  it('a sheet re-sync still works when the rows table is missing', async () => {
    h.existing = { ...h.existing, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/abc', source_ref: null }
    h.saveFails = true
    const res = await patch({ resync: true })
    expect(res.status).toBe(200)
    expect(h.updates[0]).toMatchObject({ content: 'SHEET[old purpose]', status: 'pending' })
  })
})

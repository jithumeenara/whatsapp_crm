import { beforeEach, describe, expect, it, vi } from 'vitest'

// A sweep that changes a sheet or a website records what changed and when.

const h = vi.hoisted(() => ({
  due: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  summary: '2 rows added' as string | null,
  saveFails: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findMany: async () => h.due,
      update: async ({ data }: { data: Record<string, unknown> }) => { h.updates.push(data) },
    },
    aiConfig: { findUnique: async () => ({ provider_keys: null }) },
  },
}))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: async (_n: string, fn: () => unknown) => fn() }))
vi.mock('./web-extract', () => ({ fetchPageText: async () => ({ text: 'new page text here' }) }))
vi.mock('./google-sheet', () => ({
  fetchSheetForAccount: async () => ({ headers: ['A'], rows: [['1']], truncated: false }),
  serializeSheet: () => 'NEW SHEET TEXT',
}))
vi.mock('./sheet-rows', async (orig) => ({
  ...(await orig<typeof import('./sheet-rows')>()),
  saveSheetSync: async () => {
    if (h.saveFails) throw new Error('relation "ai_knowledge_sheet_rows" does not exist')
    return { summary: h.summary }
  },
}))
vi.mock('./data-store-source', () => ({ serializeDataTable: async () => ({ text: 'T' }) }))
vi.mock('./chatbot-source', () => ({ serializeChatbot: async () => ({ text: 'B' }) }))
vi.mock('./knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('./providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('./company-profile', () => ({ loadCompanyProfile: async () => null }))

import { sweepWebsiteKnowledge } from './knowledge-sweep'

const base = { account_id: 'acc', ai_config_id: 'cfg', description: null, source_ref: null }

beforeEach(() => {
  h.due = []
  h.updates = []
  h.summary = '2 rows added'
  h.saveFails = false
})

describe('sweep records what changed', () => {
  it('a changed sheet gets the row summary', async () => {
    h.due = [{ ...base, id: 's', kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'OLD' }]
    const r = await sweepWebsiteKnowledge()
    expect(r.resynced).toBe(1)
    expect(h.updates[0]).toMatchObject({ content: 'NEW SHEET TEXT', status: 'pending', last_change: { summary: '2 rows added' } })
    expect(typeof (h.updates[0].last_change as { at: string }).at).toBe('string')
  })

  it('a changed website gets a character count', async () => {
    h.due = [{ ...base, id: 'w', kind: 'website', source_url: 'https://x.test', content: 'new page text' }]
    await sweepWebsiteKnowledge()
    expect(h.updates[0]).toMatchObject({ last_change: { summary: '5 characters added' } })
  })

  it('an unchanged sheet records no change, only that it was checked', async () => {
    h.due = [{ ...base, id: 's', kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'NEW SHEET TEXT' }]
    const r = await sweepWebsiteKnowledge()
    expect(r.unchanged).toBe(1)
    expect(h.updates[0]).not.toHaveProperty('last_change')
    expect(h.updates[0]).toHaveProperty('last_synced_at')
  })

  // Deploy order: code before migration 215 must not break syncing the text.
  it('a missing rows table does not fail the sweep: the text still syncs', async () => {
    h.saveFails = true
    h.due = [{ ...base, id: 's', kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'OLD' }]
    const r = await sweepWebsiteKnowledge()
    expect(r.failed).toBe(0)
    expect(r.resynced).toBe(1)
    expect(h.updates[0]).toMatchObject({ content: 'NEW SHEET TEXT', status: 'pending', last_change: { summary: 'Content changed.' } })
  })

  it('a changed sheet with no earlier rows still says the content changed', async () => {
    h.summary = null
    h.due = [{ ...base, id: 's', kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'OLD' }]
    await sweepWebsiteKnowledge()
    expect(h.updates[0]).toMatchObject({ last_change: { summary: 'Content changed.' } })
  })
})

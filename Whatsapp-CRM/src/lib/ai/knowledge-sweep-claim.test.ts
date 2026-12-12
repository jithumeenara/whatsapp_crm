import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The hourly sweep and the ten-minute retry both look at failed entries. Two runners at the same
 * moment would both fetch the same source and both write. The item is claimed first, with a
 * conditional update; only the runner that wins the claim fetches.
 */
const h = vi.hoisted(() => ({
  due: [] as Array<Record<string, unknown>>,
  fetches: 0,
  claimWins: true,
  claims: [] as string[],
  execResults: [] as number[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: { findMany: async () => h.due, update: async () => undefined },
    aiConfig: { findUnique: async () => ({ provider_keys: null }) },
    $executeRaw: async () => h.execResults.shift() ?? 1,
  },
}))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: async (_n: string, fn: () => unknown) => fn() }))
vi.mock('./web-extract', () => ({ fetchPageText: async () => ({ text: 'page' }) }))
vi.mock('./google-sheet', () => ({
  fetchSheetForAccount: async () => {
    h.fetches++
    return { headers: ['A'], rows: [['1']], truncated: false }
  },
  serializeSheet: () => 'NEW',
}))
vi.mock('./sheet-rows', async (orig) => ({ ...(await orig<typeof import('./sheet-rows')>()), saveSheetSync: async () => ({ summary: null }) }))
vi.mock('./data-store-source', () => ({ serializeDataTable: async () => ({ text: 'T' }) }))
vi.mock('./chatbot-source', () => ({ serializeChatbot: async () => ({ text: 'B' }) }))
vi.mock('./knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('./providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
vi.mock('./sync-retry', async (orig) => ({
  ...(await orig<typeof import('./sync-retry')>()),
  loadRetryRows: async () => new Map([['s1', { attempts: 1, next_retry_at: new Date(Date.now() - 60_000) }]]),
  saveFailure: async () => undefined,
  clearRetry: async () => undefined,
  claimRetry: async (item: { id: string }) => {
    h.claims.push(item.id)
    return h.claimWins
  },
}))

import { retryFailedKnowledge } from './knowledge-sweep'

const failed = {
  id: 's1', status: 'failed', last_synced_at: new Date(Date.now() - 5 * 60_000), account_id: 'acc', ai_config_id: 'cfg',
  description: null, source_ref: null, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'OLD',
}

beforeEach(() => {
  h.due = [failed]
  h.fetches = 0
  h.claimWins = true
  h.claims = []
})

describe('claiming a failed entry before fetching it', () => {
  it('the runner that wins the claim fetches', async () => {
    await retryFailedKnowledge()
    expect(h.claims).toEqual(['s1'])
    expect(h.fetches).toBe(1)
  })

  it('a runner that loses the claim does not fetch', async () => {
    h.claimWins = false
    await retryFailedKnowledge()
    expect(h.claims).toEqual(['s1'])
    expect(h.fetches).toBe(0)
  })
})

describe('claimRetry', () => {
  it('is true when the conditional update changed a row, false when another runner got there first', async () => {
    const { claimRetry: realClaim } = await vi.importActual<typeof import('./sync-retry')>('./sync-retry')
    const now = new Date()
    const row = { attempts: 1, next_retry_at: new Date(now.getTime() - 1000) }
    h.execResults = [1]
    expect(await realClaim({ id: 's1', account_id: 'acc' }, row, now)).toBe(true)
    h.execResults = [0]
    expect(await realClaim({ id: 's1', account_id: 'acc' }, row, now)).toBe(false)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A knowledge entry whose live source could not be read (a sheet that was
 * un-shared, a site that is down) is tried again on its own, a bounded
 * number of times with growing waits — 10 minutes, 1 hour, 6 hours — and
 * then stays failed with a plain reason until somebody re-syncs it.
 */

const h = vi.hoisted(() => ({
  due: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  fetches: 0,
  sheetFails: true,
  sheetText: 'NEW SHEET TEXT',
  rows: new Map<string, { attempts: number; next_retry_at: Date | null }>(),
  cleared: [] as string[],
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
vi.mock('./web-extract', () => ({ fetchPageText: async () => ({ text: 'page' }) }))
vi.mock('./google-sheet', () => ({
  fetchSheetForAccount: async () => {
    h.fetches++
    if (h.sheetFails) throw new Error('That sheet is not shared. Share it as "Anyone with the link".')
    return { headers: ['A'], rows: [['1']], truncated: false }
  },
  serializeSheet: () => h.sheetText,
}))
vi.mock('./sheet-rows', async (orig) => ({
  ...(await orig<typeof import('./sheet-rows')>()),
  saveSheetSync: async () => ({ summary: null }),
}))
vi.mock('./data-store-source', () => ({ serializeDataTable: async () => ({ text: 'T' }) }))
vi.mock('./chatbot-source', () => ({ serializeChatbot: async () => ({ text: 'B' }) }))
vi.mock('./knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('./providers/registry', () => ({ geminiCredentials: () => ({ apiKey: null, model: null }) }))
// The retry table, in memory; the rules (backoff, who is ready) stay real.
vi.mock('./sync-retry', async (orig) => ({
  ...(await orig<typeof import('./sync-retry')>()),
  loadRetryRows: async (ids: string[]) => new Map(ids.filter((i) => h.rows.has(i)).map((i) => [i, h.rows.get(i)!])),
  saveFailure: async (item: { id: string }, attempts: number, next: Date | null) => { h.rows.set(item.id, { attempts, next_retry_at: next }) },
  clearRetry: async (id: string) => { h.cleared.push(id); h.rows.delete(id) },
}))

import { sweepWebsiteKnowledge } from './knowledge-sweep'
import { failedItemReady, failureMessage, nextAfterFailure } from './sync-retry'

const MIN = 60_000
const HOUR = 60 * MIN
const base = { account_id: 'acc', ai_config_id: 'cfg', description: null, source_ref: null, kind: 'sheet', source_url: 'https://docs.google.com/spreadsheets/d/x', content: 'OLD' }
const failed = (over: Record<string, unknown> = {}) => ({ ...base, id: 's1', status: 'failed', last_synced_at: new Date(Date.now() - 5 * MIN), ...over })

beforeEach(() => {
  h.due = []
  h.updates = []
  h.fetches = 0
  h.sheetFails = true
  h.sheetText = 'NEW SHEET TEXT'
  h.rows = new Map()
  h.cleared = []
})

describe('the retry schedule', () => {
  const now = new Date('2026-12-12T10:00:00Z')
  it('waits 10 minutes, then 1 hour, then 6 hours, then gives up', () => {
    expect(nextAfterFailure(0, now)).toEqual({ attempts: 1, nextRetryAt: new Date(now.getTime() + 10 * MIN) })
    expect(nextAfterFailure(1, now)).toEqual({ attempts: 2, nextRetryAt: new Date(now.getTime() + HOUR) })
    expect(nextAfterFailure(2, now)).toEqual({ attempts: 3, nextRetryAt: new Date(now.getTime() + 6 * HOUR) })
    expect(nextAfterFailure(3, now)).toEqual({ attempts: 4, nextRetryAt: null })
  })

  it('says in plain words what happens next, and when it has stopped', () => {
    const first = failureMessage('The sheet is not shared.', 1, false)
    expect(first).toContain('The sheet is not shared.')
    expect(first).toMatch(/again automatically in 10 minutes/)
    expect(failureMessage('x', 2, false)).toMatch(/1 hour/)
    expect(failureMessage('x', 3, false)).toMatch(/6 hours/)
    const last = failureMessage('The sheet is not shared.', 4, true)
    expect(last).toMatch(/stopped/)
    expect(last).toMatch(/Re-sync now/)
  })

  it('a failed entry is ready only when its time has come, never once it has given up', () => {
    const item = { kind: 'sheet', last_synced_at: new Date(now.getTime() - 5 * MIN) }
    expect(failedItemReady(item, { attempts: 1, next_retry_at: new Date(now.getTime() - MIN) }, now)).toBe(true)
    expect(failedItemReady(item, { attempts: 1, next_retry_at: new Date(now.getTime() + MIN) }, now)).toBe(false)
    expect(failedItemReady(item, { attempts: 4, next_retry_at: null }, now)).toBe(false)
  })

  it('a failure with no record (before this existed) waits for its normal turn', () => {
    expect(failedItemReady({ kind: 'sheet', last_synced_at: new Date(now.getTime() - 5 * MIN) }, undefined, now)).toBe(false)
    expect(failedItemReady({ kind: 'sheet', last_synced_at: new Date(now.getTime() - 2 * HOUR) }, undefined, now)).toBe(true)
    expect(failedItemReady({ kind: 'website', last_synced_at: new Date(now.getTime() - 2 * HOUR) }, undefined, now)).toBe(false)
    expect(failedItemReady({ kind: 'website', last_synced_at: new Date(now.getTime() - 25 * HOUR) }, undefined, now)).toBe(true)
  })
})

describe('the sweep retries a failed source a bounded number of times', () => {
  it('a first failure is recorded with the reason, a retry time and what happens next', async () => {
    h.due = [{ ...base, id: 's1', status: 'trained', last_synced_at: null }]
    const r = await sweepWebsiteKnowledge()
    expect(r.failed).toBe(1)
    expect(h.updates[0]).toMatchObject({ status: 'failed' })
    expect(String(h.updates[0].last_error)).toContain('That sheet is not shared')
    expect(String(h.updates[0].last_error)).toMatch(/again automatically in 10 minutes/)
    const row = h.rows.get('s1')!
    expect(row.attempts).toBe(1)
    expect(row.next_retry_at!.getTime()).toBeGreaterThan(Date.now() + 9 * MIN)
    expect(row.next_retry_at!.getTime()).toBeLessThan(Date.now() + 11 * MIN)
  })

  it('does not touch a failed entry before its retry time', async () => {
    h.rows.set('s1', { attempts: 1, next_retry_at: new Date(Date.now() + 5 * MIN) })
    h.due = [failed()]
    await sweepWebsiteKnowledge()
    expect(h.fetches).toBe(0)
    expect(h.updates).toHaveLength(0)
  })

  it('tries a failed entry again once its time has come, and a second failure waits an hour', async () => {
    h.rows.set('s1', { attempts: 1, next_retry_at: new Date(Date.now() - MIN) })
    h.due = [failed()]
    await sweepWebsiteKnowledge()
    expect(h.fetches).toBe(1)
    expect(h.rows.get('s1')!.attempts).toBe(2)
    expect(String(h.updates[0].last_error)).toMatch(/1 hour/)
  })

  it('after the last retry it stays failed, says it has stopped, and is never fetched again', async () => {
    h.rows.set('s1', { attempts: 3, next_retry_at: new Date(Date.now() - MIN) })
    h.due = [failed()]
    await sweepWebsiteKnowledge()
    expect(h.updates[0]).toMatchObject({ status: 'failed' })
    expect(String(h.updates[0].last_error)).toMatch(/stopped/)
    expect(h.rows.get('s1')).toEqual({ attempts: 4, next_retry_at: null })

    h.updates = []
    h.fetches = 0
    h.due = [failed({ last_synced_at: new Date(Date.now() - 48 * HOUR) })]
    await sweepWebsiteKnowledge()
    expect(h.fetches).toBe(0)
    expect(h.updates).toHaveLength(0)
  })

  it('a retry that works clears the failure: pending again, no error, record removed', async () => {
    h.sheetFails = false
    h.rows.set('s1', { attempts: 2, next_retry_at: new Date(Date.now() - MIN) })
    h.due = [failed()]
    const r = await sweepWebsiteKnowledge()
    expect(r.resynced).toBe(1)
    expect(h.updates[0]).toMatchObject({ status: 'pending', last_error: null, content: 'NEW SHEET TEXT' })
    expect(h.cleared).toContain('s1')
  })

  it('a retry that finds the same text still leaves "failed" behind: pending, no error', async () => {
    h.sheetFails = false
    h.sheetText = 'OLD'
    h.rows.set('s1', { attempts: 1, next_retry_at: new Date(Date.now() - MIN) })
    h.due = [failed()]
    const r = await sweepWebsiteKnowledge()
    expect(r.unchanged).toBe(1)
    expect(h.updates[0]).toMatchObject({ status: 'pending', last_error: null })
    expect(h.cleared).toContain('s1')
  })
})

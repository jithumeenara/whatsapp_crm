import { describe, expect, it, vi } from 'vitest'

/**
 * The searchable tables are described in the shared opening of the customer
 * prompt (implicit caching), so they must come back in the same order every
 * time - by name, then id - and only this account's.
 */

const h = vi.hoisted(() => ({ tableArgs: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg-1' }) },
    dataTable: {
      findMany: async (a: Record<string, unknown>) => {
        h.tableArgs.push(a)
        return []
      },
    },
    dataRecord: { findMany: async () => [] },
  },
}))
vi.mock('./knowledge-store', () => ({
  loadKnowledge: async () => ({ tables: [{ tableId: 't1', knowledgeId: 'k1', purpose: null }] }),
}))
vi.mock('./sheet-rows', () => ({ loadSearchableSheets: async () => [] }))
vi.mock('./company-profile', () => ({ loadCompanyProfile: async () => null }))

import { loadSearchableTables } from './table-search-store'

describe('loadSearchableTables order', () => {
  it('asks for this account only, in a fixed order', async () => {
    await loadSearchableTables('acc-order-1')
    expect(h.tableArgs[0]).toMatchObject({
      where: { account_id: 'acc-order-1' },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    })
  })
})

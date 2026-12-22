import { describe, expect, it, vi } from 'vitest'

/**
 * The business's tool rules sit in the shared opening of the customer prompt
 * (implicit caching), so every list they print must come back in the same
 * order on every call. Without a final tie-breaker Postgres may return rows
 * in any order - after an update or vacuum two sheets, or two forms with the
 * same sort_order, can swap places and the shared opening breaks there.
 */

const h = vi.hoisted(() => ({
  sheetArgs: [] as Array<Record<string, unknown>>,
  formArgs: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg-1' }) },
    aiKnowledgeItem: {
      findMany: async (a: Record<string, unknown>) => {
        h.sheetArgs.push(a)
        return []
      },
    },
    aiKnowledgeSheetRows: { findMany: async () => [] },
    dataTable: {
      findMany: async (a: Record<string, unknown>) => {
        h.formArgs.push(a)
        return []
      },
    },
  },
}))
vi.mock('./knowledge-store', () => ({
  loadKnowledge: async () => ({ documents: [{ id: 'k1' }, { id: 'k2' }], tables: [] }),
}))

import { loadSearchableSheets } from './sheet-rows'
import { listRegistrationForms } from './registration'

describe('tool text lists come back in a fixed order', () => {
  it('searchable sheets: by name, then id, this account only', async () => {
    await loadSearchableSheets('acc-order-sheets')
    expect(h.sheetArgs[0]).toMatchObject({
      where: { account_id: 'acc-order-sheets', kind: 'sheet' },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    })
  })

  it('registration forms and their fields: sort_order, then id', async () => {
    await listRegistrationForms('acc-order-forms')
    const args = h.formArgs[0] as { where: unknown; orderBy: unknown; select: { fields: { orderBy: unknown } } }
    expect(args.where).toMatchObject({ account_id: 'acc-order-forms' })
    expect(args.orderBy).toEqual([{ sort_order: 'asc' }, { id: 'asc' }])
    expect(args.select.fields.orderBy).toEqual([{ sort_order: 'asc' }, { id: 'asc' }])
  })
})

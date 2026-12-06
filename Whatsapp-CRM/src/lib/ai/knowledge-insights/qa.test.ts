import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ order: [] as string[], updateData: [] as Array<Record<string, unknown>>, existing: true }))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg' }) },
    aiKnowledgeItem: {
      findFirst: async () => (h.existing ? { id: 'Q9', ai_config_id: 'cfg' } : null),
      updateMany: async (a: { data: Record<string, unknown> }) => { h.order.push('update'); h.updateData.push(a.data); return { count: 1 } },
      create: async () => ({ id: 'new', name: 'n', ai_config_id: 'cfg' }),
    },
  },
}))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('./versions', () => ({ snapshotItemVersion: async () => { h.order.push('snapshot'); return 'v1' } }))

import { updateQaEntry } from './qa'

beforeEach(() => { h.order = []; h.updateData = []; h.existing = true })

describe('updateQaEntry keeps the old text as a version', () => {
  it('takes the snapshot before it writes the new text', async () => {
    await updateQaEntry('acc', 'Q9', 'u1', 'New question?', 'New answer')
    expect(h.order).toEqual(['snapshot', 'update'])
  })

  it('writes no snapshot and no change for an entry that is not found', async () => {
    h.existing = false
    expect(await updateQaEntry('acc', 'Q9', 'u1', 'q', 'a')).toBeNull()
    expect(h.order).toEqual([])
  })

  it('a null question keeps the entry\'s own question and name', async () => {
    await updateQaEntry('acc', 'Q9', 'u1', null, 'New answer')
    expect(h.updateData[0]).toEqual({ answer: 'New answer', status: 'pending' })
  })

  it('a new question replaces the question and the entry name', async () => {
    await updateQaEntry('acc', 'Q9', 'u1', 'What is the MBA fee?', 'Rs 10,400')
    expect(h.updateData[0]).toEqual({ question: 'What is the MBA fee?', name: 'What is the MBA fee?', answer: 'Rs 10,400', status: 'pending' })
  })
})

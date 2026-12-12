import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ created: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg' }) },
    aiKnowledgeItem: { create: async (a: { data: Record<string, unknown> }) => { h.created.push(a.data); return { id: 'new', name: 'n', ai_config_id: 'cfg' } } },
  },
}))
vi.mock('@/lib/ai/knowledge-store', () => ({ invalidateKnowledge: () => {} }))
vi.mock('@/lib/ai/knowledge-refresh', () => ({ scheduleKnowledgeRefresh: () => {} }))
vi.mock('./versions', () => ({ snapshotItemVersion: async () => 'v1' }))

import { createQaEntry } from './qa'

beforeEach(() => { h.created = [] })

// Review fix M2: an answer typed on the owner's phone must not become customer-usable knowledge before anybody reviewed it.
describe('createQaEntry', () => {
  it('saves an owner_answer disabled, so it is reviewed before the AI may use it', async () => {
    await createQaEntry('acc', 'What is the fee?', 'Rs 5000', 'owner_answer')
    expect(h.created[0]).toMatchObject({ source: 'owner_answer', status: 'disabled' })
  })
  it('every other source keeps working exactly as before (pending, usable)', async () => {
    await createQaEntry('acc', 'What is the fee?', 'Rs 5000')
    await createQaEntry('acc', 'What is the fee?', 'Rs 5000', 'gap')
    expect(h.created.map((c) => c.status)).toEqual(['pending', 'pending'])
  })
})

describe('createQaEntry for an owner answer a person approved', () => {
  it('is usable (pending) once reviewed, and keeps its owner_answer source', async () => {
    await createQaEntry('acc', 'What is the fee?', 'Rs 5000', 'owner_answer', true)
    expect(h.created[0]).toMatchObject({ source: 'owner_answer', status: 'pending' })
  })
})

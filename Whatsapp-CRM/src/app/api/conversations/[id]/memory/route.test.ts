import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Staff view of a chat's memory (S2): own workspace only, an agent only on
 *  their own chats, read-only, nothing but the memory itself returned. */

const h = vi.hoisted(() => ({
  role: 'admin',
  where: null as Record<string, unknown> | null,
  found: true,
  loaded: [] as Array<{ account: string; conversation: string }>,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    userId: 'u1',
    accountId: 'acc-1',
    role: h.role,
    db: {
      conversation: {
        findFirst: async (q: { where: Record<string, unknown> }) => {
          h.where = q.where
          return h.found ? { id: 'conv-1' } : null
        },
      },
    },
  }),
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/ai/conversation-memory-store', () => ({
  memorySettingsFor: async () => ({ mode: 'observe' }),
  loadMemory: async (account: string, conversation: string) => {
    h.loaded.push({ account, conversation })
    return { memory: { want: 'car course', facts: [], asked: [], shown: [], objections: [], open_action: null, summary: null }, updatedAt: new Date('2026-12-19T10:00:00Z') }
  },
}))

import { GET } from './route'

const get = (id: string) => GET(new Request('http://x') as never, { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.role = 'admin'
  h.where = null
  h.found = true
  h.loaded = []
})

describe('GET /api/conversations/[id]/memory', () => {
  it("is scoped to the caller's workspace", async () => {
    await get('conv-1')
    expect(h.where).toMatchObject({ id: 'conv-1', account_id: 'acc-1' })
  })

  it('an agent only sees chats assigned to them', async () => {
    h.role = 'agent'
    await get('conv-1')
    expect(h.where).toMatchObject({ assigned_agent_id: 'u1' })
  })

  it("someone else's chat is not found, and nothing is read", async () => {
    h.found = false
    expect((await get('conv-other')).status).toBe(404)
    expect(h.loaded).toEqual([])
  })

  it('returns the mode and the memory', async () => {
    const body = await (await get('conv-1')).json()
    expect(body).toEqual({ mode: 'observe', memory: expect.objectContaining({ want: 'car course' }), updated_at: '2026-12-19T10:00:00.000Z' })
    expect(h.loaded).toEqual([{ account: 'acc-1', conversation: 'conv-1' }])
  })
})

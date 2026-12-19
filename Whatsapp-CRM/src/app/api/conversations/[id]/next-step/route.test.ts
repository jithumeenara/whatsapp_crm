import { beforeEach, describe, expect, it, vi } from 'vitest'

/** A chat's suggested next step (S6): own workspace, an agent only on their
 *  own chats, nothing while off, and never the model's raw proposal. */

const h = vi.hoisted(() => ({
  role: 'admin',
  mode: 'observe',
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
vi.mock('@/lib/ai/next-step-store', () => ({
  nextStepSettingsFor: async () => ({ mode: h.mode }),
  loadNextStep: async (account: string, conversation: string) => {
    h.loaded.push({ account, conversation })
    return { action: 'offer_step', detail: null, step: 'Book a visit', when: 'tomorrow 9:00 AM', needsTemplate: false, reason: 'ready', proposed: 'handover', at: '2026-12-19T10:00:00.000Z' }
  },
}))

import { GET } from './route'

const get = (id: string) => GET(new Request('http://x') as never, { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.role = 'admin'
  h.mode = 'observe'
  h.where = null
  h.found = true
  h.loaded = []
})

describe('GET /api/conversations/[id]/next-step', () => {
  it("is scoped to the caller's workspace, and an agent to their own chats", async () => {
    await get('conv-1')
    expect(h.where).toEqual({ id: 'conv-1', account_id: 'acc-1' })
    h.role = 'agent'
    await get('conv-1')
    expect(h.where).toEqual({ id: 'conv-1', account_id: 'acc-1', assigned_agent_id: 'u1' })
  })

  it('404 for a chat that is not theirs, and nothing is read', async () => {
    h.found = false
    expect((await get('conv-x')).status).toBe(404)
    expect(h.loaded).toEqual([])
  })

  it('returns the checked step as one line, without the raw proposal', async () => {
    expect(await (await get('conv-1')).json()).toEqual({
      mode: 'observe',
      step: { action: 'offer_step', text: 'Offer: Book a visit (opens tomorrow 9:00 AM)', reason: 'ready', needsTemplate: false, at: '2026-12-19T10:00:00.000Z' },
    })
  })

  it('off: nothing is loaded or shown', async () => {
    h.mode = 'off'
    expect(await (await get('conv-1')).json()).toEqual({ mode: 'off', step: null })
    expect(h.loaded).toEqual([])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/** A chat's lead-temperature reading (S5): own workspace, an agent only on
 *  their own chats, nothing while off, and never which lead it moved. */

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
vi.mock('@/lib/ai/temperature-store', () => ({
  temperatureSettingsFor: async () => ({ mode: h.mode }),
  loadStage: async (account: string, conversation: string) => {
    h.loaded.push({ account, conversation })
    return { stage: 'hot', reason: 'r', evidence: ['naale varam'], signals: ['gave_timeline'], proposed: null, at: '2026-12-19T10:00:00.000Z', applied: { lead_id: 'L-secret', score: 'Hot' } }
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

describe('GET /api/conversations/[id]/stage', () => {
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

  it('returns the reading without the lead it moved or the raw signals', async () => {
    const body = await (await get('conv-1')).json()
    expect(body).toEqual({
      mode: 'observe',
      reading: { stage: 'hot', reason: 'r', evidence: ['naale varam'], proposed: null, at: '2026-12-19T10:00:00.000Z' },
    })
    expect(JSON.stringify(body)).not.toContain('L-secret')
  })

  it('off: no reading is loaded or shown', async () => {
    h.mode = 'off'
    expect(await (await get('conv-1')).json()).toEqual({ mode: 'off', reading: null })
    expect(h.loaded).toEqual([])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The lead page's next step (S6): the lead must be this workspace's, an
 *  agent only sees suggestions from chats assigned to them, nothing while off. */

const h = vi.hoisted(() => ({
  role: 'admin',
  mode: 'act',
  lead: { contact_id: 'ct1' } as { contact_id: string | null } | null,
  leadWhere: null as unknown,
  convWhere: null as unknown,
  asked: [] as string[][],
  pageDenied: false,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ userId: 'u1', accountId: 'acc-1', role: h.role }),
  assertPageAccess: () => {
    if (h.pageDenied) throw Object.assign(new Error('Forbidden'), { status: 403 })
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findFirst: async (q: { where: unknown }) => {
        h.leadWhere = q.where
        return h.lead
      },
    },
    conversation: {
      findMany: async (q: { where: unknown }) => {
        h.convWhere = q.where
        return [{ id: 'conv-1' }]
      },
    },
  },
}))
vi.mock('@/lib/ai/next-step-store', () => ({
  nextStepSettingsFor: async () => ({ mode: h.mode }),
  latestNextStep: async (_account: string, ids: string[]) => {
    h.asked.push(ids)
    return { conversationId: 'conv-1', step: { action: 'ask_detail', detail: 'Preferred day', step: null, when: null, needsTemplate: false, reason: 'r', proposed: null, at: 'x' } }
  },
}))

import { GET } from './route'

const get = (id: string) => GET(new Request('http://x') as never, { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.role = 'admin'
  h.mode = 'act'
  h.lead = { contact_id: 'ct1' }
  h.leadWhere = null
  h.convWhere = null
  h.asked = []
  h.pageDenied = false
})

describe('GET /api/leads/[id]/next-step', () => {
  it("loads the lead only within the caller's workspace", async () => {
    await get('L1')
    expect(h.leadWhere).toEqual({ id: 'L1', account_id: 'acc-1' })
    h.lead = null
    expect((await get('L-other')).status).toBe(404)
    expect(h.asked).toHaveLength(1)
  })

  it('an agent only sees suggestions from their own chats', async () => {
    h.role = 'agent'
    await get('L1')
    expect(h.convWhere).toEqual({ contact_id: 'ct1', account_id: 'acc-1', assigned_agent_id: 'u1' })
  })

  it('without page access, nothing is read', async () => {
    h.pageDenied = true
    expect((await get('L1')).status).toBe(403)
    expect(h.leadWhere).toBeNull()
  })

  it('returns the step as one line', async () => {
    expect(await (await get('L1')).json()).toEqual({
      mode: 'act',
      step: { action: 'ask_detail', text: 'Ask: Preferred day', reason: 'r', needsTemplate: false, at: 'x' },
    })
  })

  it('off: nothing is looked up', async () => {
    h.mode = 'off'
    expect(await (await get('L1')).json()).toEqual({ mode: 'off', step: null })
    expect(h.asked).toEqual([])
  })
})

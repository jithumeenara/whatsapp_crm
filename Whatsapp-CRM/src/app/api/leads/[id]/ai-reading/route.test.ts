import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The lead page's AI reading (S5): the lead must be this workspace's, an
 *  agent only sees readings from chats assigned to them, nothing while off. */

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
vi.mock('@/lib/ai/temperature-store', () => ({
  temperatureSettingsFor: async () => ({ mode: h.mode }),
  latestStage: async (_account: string, ids: string[]) => {
    h.asked.push(ids)
    return { conversationId: 'conv-1', reading: { stage: 'qualified', reason: 'r', evidence: ['two wheeler'], signals: [], proposed: 'hot', at: 'x', applied: { lead_id: 'L9', score: 'Warm' } } }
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

describe('GET /api/leads/[id]/ai-reading', () => {
  it("only this workspace's lead; another account's is a 404 and nothing is read", async () => {
    h.lead = null
    expect((await get('L-other')).status).toBe(404)
    expect(h.leadWhere).toEqual({ id: 'L-other', account_id: 'acc-1' })
    expect(h.asked).toEqual([])
  })

  it('a member without the Leads page gets nothing', async () => {
    h.pageDenied = true
    expect((await get('L1')).status).toBe(403)
  })

  it("an agent's readings come only from chats assigned to them", async () => {
    h.role = 'agent'
    await get('L1')
    expect(h.convWhere).toEqual({ contact_id: 'ct1', account_id: 'acc-1', assigned_agent_id: 'u1' })
  })

  it('returns stage, why and words — not the lead it moved', async () => {
    const body = await (await get('L1')).json()
    expect(body).toEqual({ mode: 'act', reading: { stage: 'qualified', reason: 'r', evidence: ['two wheeler'], proposed: 'hot', at: 'x' } })
  })

  it('off: nothing is read', async () => {
    h.mode = 'off'
    expect(await (await get('L1')).json()).toEqual({ mode: 'off', reading: null })
    expect(h.asked).toEqual([])
  })
})

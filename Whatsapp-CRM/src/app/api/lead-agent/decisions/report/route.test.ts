import { beforeEach, describe, expect, it, vi } from 'vitest'

// 1b extra: the decisions report names who answered, so owners and admins only.
const h = vi.hoisted(() => ({ role: 'admin', accounts: [] as string[], fails: false }))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc-1', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/lead-agent/decisions/report', async (orig) => {
  const real = await orig<typeof import('@/lib/lead-agent/decisions/report')>()
  return {
    ...real,
    loadDecisionReport: async (accountId: string) => {
      h.accounts.push(accountId)
      if (h.fails) throw new Error('relation "lead_agent_decisions" does not exist at 10.0.0.5')
      return real.summariseDecisions([], new Map())
    },
  }
})

import { GET } from './route'

beforeEach(() => { h.role = 'admin'; h.accounts = []; h.fails = false })

describe('GET /api/lead-agent/decisions/report', () => {
  it('owners and admins read it; supervisors, agents and viewers cannot', async () => {
    for (const role of ['admin', 'owner']) { h.role = role; expect((await GET()).status, role).toBe(200) }
    for (const role of ['supervisor', 'agent', 'viewer']) { h.role = role; expect((await GET()).status, role).toBe(403) }
    expect(h.accounts.every((a) => a === 'acc-1')).toBe(true)
  })

  it('a failure is a plain message, never the database error', async () => {
    h.fails = true
    const res = await GET()
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toMatch(/10\.0\.0\.5|relation/)
  })

  it('pressed again and again is held back per workspace (429)', async () => {
    h.role = 'owner'
    const codes: number[] = []
    for (let i = 0; i < 14; i++) codes.push((await GET()).status)
    expect(codes).toContain(429)
  })
})

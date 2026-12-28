import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7e: the "What I learned" tab. It names the team's best closers, so owners and admins only.
const h = vi.hoisted(() => ({ role: 'admin', accounts: [] as string[], fails: false }))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc-1', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/lead-agent/weekly-learned', async (orig) => {
  const real = await orig<typeof import('@/lib/lead-agent/weekly-learned')>()
  return {
    ...real,
    buildLearnedReport: async (accountId: string, from: Date, to: Date) => {
      h.accounts.push(accountId)
      if (h.fails) throw new Error('relation "lead_agent_actions" does not exist at 10.0.0.5')
      // Today and the six local days before it.
      expect(to.getTime() - from.getTime()).toBeGreaterThan(6 * 86_400_000)
      expect(to.getTime() - from.getTime()).toBeLessThanOrEqual(7 * 86_400_000)
      return {
        from: from.toISOString(), to: to.toISOString(), days: { first: '2026-12-22', last: '2026-12-28' }, partial: false,
        did: real.tallyActions([{ action: 'draft_message', status: 'sent', edited: false, win_back: false, booking: false, paid: false, by_human: true, n: 2 }], { flagged: 0, cleared: 0 }),
        learned: { closedLeads: 40, sources: [], closers: [{ name: 'Priya', source: 'instagram', won: 9, closed: 12, teamWon: 14, teamClosed: 26 }], style: null, busy: null },
      }
    },
  }
})

import { GET } from './route'

beforeEach(() => { h.role = 'admin'; h.accounts = []; h.fails = false })

describe('GET /api/lead-agent/learned', () => {
  it('owners and admins read it; supervisors, agents and viewers cannot', async () => {
    for (const role of ['admin', 'owner']) {
      h.role = role
      expect((await GET()).status, role).toBe(200)
    }
    for (const role of ['supervisor', 'agent', 'viewer']) {
      h.role = role
      expect((await GET()).status, role).toBe(403)
    }
    expect(h.accounts.every((a) => a === 'acc-1')).toBe(true)
  })

  it('returns the sentences only: no ids or raw counts objects', async () => {
    const j = await (await GET()).json()
    expect(Object.keys(j).sort()).toEqual(['closedLeads', 'days', 'did', 'learned', 'partial'])
    expect(j.did).toEqual(['Wrote 2 reply drafts: your team sent 2.'])
    expect(j.learned[0]).toMatch(/^Priya wins leads from Instagram most often/)
    expect(JSON.stringify(j)).not.toMatch(/acc-1|u1/)
  })

  it('a failure is a plain message, never the database error', async () => {
    h.fails = true
    const res = await GET()
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).not.toMatch(/10\.0\.0\.5|relation/)
  })

  it('Refresh pressed again and again is held back per workspace (429), before any query', async () => {
    h.role = 'owner'
    const before = h.accounts.length
    const codes: number[] = []
    for (let i = 0; i < 10; i++) codes.push((await GET()).status)
    expect(codes).toContain(429)
    expect(h.accounts.length - before).toBeLessThanOrEqual(6)
  })
})

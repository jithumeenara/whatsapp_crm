import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ role: 'supervisor', accounts: [] as string[], fails: false, leadsPage: true, pagesAsked: [] as string[] }))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc-1', userId: 'u1', role: h.role })
  },
  assertPageAccess: (_ctx: unknown, page: string) => {
    h.pagesAsked.push(page)
    if (!h.leadsPage) { const e = new Error('You do not have access to this section.') as Error & { status: number }; e.status = 403; throw e }
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/lead-agent/practice-report', async (orig) => {
  const real = await orig<typeof import('@/lib/lead-agent/practice-report')>()
  return {
    ...real,
    loadPracticeRows: async (accountId: string) => {
      h.accounts.push(accountId)
      if (h.fails) throw new Error('relation "lead_agent_actions" does not exist at 10.0.0.5')
      return { assign: [], followUp: [], waiting: [], drafts: [], scores: [] }
    },
  }
})

import { GET } from './route'

beforeEach(() => { h.role = 'supervisor'; h.accounts = []; h.fails = false; h.leadsPage = true; h.pagesAsked = [] })

describe('GET /api/lead-agent/practice', () => {
  it('supervisors and above read it; agents and viewers cannot', async () => {
    for (const role of ['supervisor', 'admin', 'owner']) {
      h.role = role
      expect((await GET()).status, role).toBe(200)
    }
    for (const role of ['agent', 'viewer']) {
      h.role = role
      expect((await GET()).status, role).toBe(403)
    }
  })
  it('reads only the caller\'s own account, and is never cached', async () => {
    const res = await GET()
    expect(h.accounts).toEqual(['acc-1'])
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body).toMatchObject({ days: 30, since: null })
  })
  it('says whether the practice is enough to suggest Assist (nothing practised = not ready)', async () => {
    const body = await (await GET()).json()
    expect(body.ready).toMatchObject({ ready: false, why: 'none' })
  })
  it('a failure says so in plain words, without the database error', async () => {
    h.fails = true
    const res = await GET()
    expect(res.status).toBe(500)
    const text = await res.text()
    expect(text).toContain('Could not load the practice report')
    expect(text).not.toMatch(/relation|10\.0\.0\.5/)
  })
  it('a supervisor whose Leads page was taken away cannot read it (message excerpts are lead content)', async () => {
    h.leadsPage = false
    const res = await GET()
    expect(res.status).toBe(403)
    expect(h.pagesAsked).toEqual(['/leads'])
    expect(h.accounts).toEqual([])
  })
})

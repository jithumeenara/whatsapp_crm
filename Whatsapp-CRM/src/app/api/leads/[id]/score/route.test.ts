import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * GET /api/leads/[id]/score — Lead AI step 2. The lead must be this
 * workspace's (account_id in the lookup), an agent may not read somebody
 * else's lead, and nothing is computed while the Lead AI is off.
 */

const h = vi.hoisted(() => ({
  role: 'owner' as string,
  userId: 'me',
  lead: { assigned_to: 'me' } as { assigned_to: string | null; is_hidden?: boolean } | null,
  mode: 'assist',
  findArgs: [] as unknown[],
  liveArgs: [] as unknown[],
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc-1', userId: h.userId, role: h.role }),
  assertPageAccess: () => {},
  toErrorResponse: (err: unknown) => {
    throw err
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findFirst: (a: unknown) => {
        h.findArgs.push(a)
        return Promise.resolve(h.lead)
      },
    },
  },
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/leads/lead-points-store', () => ({
  livePoints: (...a: unknown[]) => {
    h.liveArgs.push(a)
    return Promise.resolve({ points: 72, reasons: [{ points: 25, text: 'Rated Hot' }], trend: 'up', weekAgo: 60, goingQuiet: null })
  },
}))

import { GET } from './route'

const ID = '11111111-2222-4333-8444-555555555555'
const get = (id = ID) => GET(new Request('http://x') as never, { params: Promise.resolve({ id }) })

describe('GET /api/leads/[id]/score', () => {
  beforeEach(() => {
    h.role = 'owner'
    h.userId = 'me'
    h.lead = { assigned_to: 'me' }
    h.mode = 'assist'
    h.findArgs = []
    h.liveArgs = []
  })

  it('returns the score, looked up inside this workspace only', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect((await res.json()).score.points).toBe(72)
    expect(h.findArgs[0]).toMatchObject({ where: { id: ID, account_id: 'acc-1' } })
    expect(h.liveArgs[0]).toEqual(['acc-1', ID, expect.any(Date), 'Asia/Kolkata'])
  })

  it('a lead of another workspace is 404 and nothing is computed', async () => {
    h.lead = null
    expect((await get()).status).toBe(404)
    expect(h.liveArgs).toHaveLength(0)
  })

  it('a malformed id is 404 without touching the database', async () => {
    expect((await get("x' OR 1=1 --")).status).toBe(404)
    expect(h.findArgs).toHaveLength(0)
  })

  it("an agent cannot read somebody else's lead; their own or an unowned one is fine", async () => {
    h.role = 'agent'
    h.lead = { assigned_to: 'someone-else' }
    expect((await get()).status).toBe(403)
    expect(h.liveArgs).toHaveLength(0)
    h.lead = { assigned_to: null }
    expect((await get()).status).toBe(200)
    h.lead = { assigned_to: 'me' }
    expect((await get()).status).toBe(200)
  })

  it('a lead hidden from agents is 404 for an agent; a supervisor still sees it', async () => {
    h.role = 'agent'
    h.lead = { assigned_to: 'me', is_hidden: true }
    expect((await get()).status).toBe(404)
    expect(h.liveArgs).toHaveLength(0)
    h.role = 'supervisor'
    expect((await get()).status).toBe(200)
  })

  it('while the Lead AI is off: score null, nothing computed', async () => {
    h.mode = 'off'
    const res = await get()
    expect(await res.json()).toEqual({ score: null })
    expect(h.liveArgs).toHaveLength(0)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 6e: the lead page says when this customer usually writes. Only while the Lead AI is on, from this workspace's own messages.
const h = vi.hoisted(() => ({
  mode: 'assist',
  usual: null as { hour: number; share: number; samples: number } | null,
  usualArgs: [] as unknown[],
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc-1', userId: 'me', role: 'owner' }),
  assertPageAccess: () => {},
  toErrorResponse: (err: unknown) => { throw err },
}))
vi.mock('@/lib/db', () => ({ prisma: { lead: { findFirst: () => Promise.resolve({ assigned_to: 'me', is_hidden: false, contact_id: 'ct-1' }) } } }))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/leads/lead-points-store', () => ({ livePoints: () => Promise.resolve({ points: 60, reasons: [], trend: null, weekAgo: null, goingQuiet: null }) }))
vi.mock('@/lib/lead-agent/reply-hour', async (orig) => ({
  ...(await orig<typeof import('@/lib/lead-agent/reply-hour')>()),
  loadUsualHour: (...a: unknown[]) => { h.usualArgs.push(a); return Promise.resolve(h.usual) },
}))

import { GET } from './route'

const ID = '11111111-2222-4333-8444-555555555555'
const get = () => GET(new Request('http://x') as never, { params: Promise.resolve({ id: ID }) })

beforeEach(() => { h.mode = 'assist'; h.usual = null; h.usualArgs = [] })

describe('usual reply hour on the lead page', () => {
  it('a clear habit: one plain line, read for this workspace and this lead\'s contact', async () => {
    h.usual = { hour: 19, share: 0.7, samples: 8 }
    const j = await (await get()).json()
    expect(j.usual_hour).toBe('Usually writes around 7 pm')
    expect(h.usualArgs[0]).toEqual(['acc-1', 'ct-1', 'Asia/Kolkata', expect.any(Date)])
  })
  it('no habit: null', async () => {
    expect((await (await get()).json()).usual_hour).toBeNull()
  })
  it('Lead AI off: nothing read at all', async () => {
    h.mode = 'off'
    expect(await (await get()).json()).toEqual({ score: null })
    expect(h.usualArgs).toHaveLength(0)
  })
})

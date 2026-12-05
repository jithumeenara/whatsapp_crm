import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * { mode: 'both' }: the concierge's two drafts, with sources and what was
 * blocked, for this workspace only (the account comes from the session,
 * never the body); agent+; rate limited like any suggestion.
 */

const ID = '11111111-2222-4333-8444-555555555555'
const h = vi.hoisted(() => ({
  role: 'agent',
  limited: false,
  calls: [] as Array<{ accountId: string; commentId: string; opts: Record<string, unknown> }>,
  result: {} as Record<string, unknown>,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async (_p: string, min: string) => {
    const rank = ['viewer', 'agent', 'supervisor', 'admin', 'owner']
    if (rank.indexOf(h.role) < rank.indexOf(min)) throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: 'acc-1', userId: 'u-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: !h.limited }), rateLimitResponse: () => new Response(null, { status: 429 }), RATE_LIMITS: { aiCall: {} } }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {} }))
vi.mock('@/lib/ai/providers/registry', () => ({ getProviderKeys: () => ({}) }))
vi.mock('@/lib/jobs/public-error', () => ({ publicErrorMessage: (_e: unknown, f: string) => f }))
vi.mock('@/lib/ai/customer-pipeline', () => ({ runCustomerTurn: async () => { throw new Error('not used for both') } }))
vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/meta/social-comments', () => ({ COMMENT_TEXT_MAX: {}, PRIVATE_REPLY_MAX: {} }))
vi.mock('@/lib/meta/comment-concierge', () => ({
  draftCommentReplies: async (accountId: string, commentId: string, opts: Record<string, unknown>) => { h.calls.push({ accountId, commentId, opts }); return h.result },
}))

import { POST } from './route'

const call = (body: unknown, id = ID) => POST(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
const pub = { text: 'Check your DM 📩', sources: [], blocked: [], confidence: 0.8 }
const priv = { text: 'The fee is ₹45,000.', sources: [{ title: 'Fees 2027 sheet', kind: 'sheet', id: 'k-1' }], blocked: ['Removed a date not found in your knowledge: 20 July'], confidence: 0.8 }

beforeEach(() => { h.role = 'agent'; h.limited = false; h.calls = []; h.result = { public: pub, private: priv } })

describe("comment suggestion, mode 'both'", () => {
  it('returns both drafts with sources and what was blocked, for the session workspace', async () => {
    const res = await call({ mode: 'both', accountId: 'acc-evil' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ public: pub, private: priv })
    expect(h.calls[0]).toMatchObject({ accountId: 'acc-1', commentId: ID, opts: { userId: 'u-1' } })
  })
  it("another workspace's comment: the concierge's not found is passed on", async () => {
    h.result = { public: null, private: null, problem: { status: 404, message: 'Comment not found.' } }
    expect((await call({ mode: 'both' })).status).toBe(404)
  })
  it('a bad id, a viewer, or over the rate limit: no drafting', async () => {
    expect((await call({ mode: 'both' }, 'x; drop')).status).toBe(404)
    h.role = 'viewer'
    expect((await call({ mode: 'both' })).status).toBe(403)
    h.role = 'agent'; h.limited = true
    expect((await call({ mode: 'both' })).status).toBe(429)
    expect(h.calls).toHaveLength(0)
  })
})

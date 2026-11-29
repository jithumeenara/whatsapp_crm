import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Commenter card: history is scoped to this workspace; Business Discovery
 * only runs for a safe @username; a picture from outside Meta's CDN is
 * dropped; no token in the response.
 */

const h = vi.hoisted(() => ({
  comment: { channel: 'instagram', from_id: 'ig-9' } as Record<string, unknown> | null,
  hist: [{ n: 4, first_at: new Date('2026-03-01'), last_at: new Date('2026-11-20'), username: 'shop.kerala', contact_id: null }] as Array<Record<string, unknown>>,
  queryValues: [] as unknown[][],
  fetched: [] as string[],
  picture: 'https://scontent.cdninstagram.com/p.jpg',
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({ accountId: 'acc-1', userId: 'u-1', role: 'viewer' }),
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }))
vi.mock('@/lib/meta/versions', () => ({ GRAPH_API_VERSION: 'v99.0' }))
vi.mock('@/lib/meta/social-messaging', () => ({ isFacebookToken: () => true }))
vi.mock('@/lib/meta/social-profile', () => ({ socialProfile: async () => ({ unavailable: true }) }))
vi.mock('@/lib/meta/social-comments', () => ({
  loadComment: async (acc: string, id: string) => (acc === 'acc-1' && id === 'c1' ? h.comment : null),
  channelAuth: async () => ({ token: 'SECRET-TOKEN', igAccountId: 'ig-biz' }),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: (_s: TemplateStringsArray, ...values: unknown[]) => { h.queryValues.push(values); return Promise.resolve(h.hist) },
    contact: { findFirst: async () => null },
  },
}))
vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  h.fetched.push(url)
  return new Response(JSON.stringify({ business_discovery: { username: 'shop.kerala', name: 'Shop', followers_count: 5400, media_count: 210, biography: 'Sarees', profile_picture_url: h.picture } }))
}))

import { GET } from './route'

const call = (id: string) => GET(new Request('http://x'), { params: Promise.resolve({ id }) })

beforeEach(() => { h.queryValues = []; h.fetched = [] })

describe('commenter card', () => {
  it('business account: public profile + history, scoped to this workspace, no token', async () => {
    const res = await call('c1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ source: 'business_account', posts: 210, comments_on_our_posts: 4, bio: 'Sarees' })
    expect(body.profile).toMatchObject({ username: 'shop.kerala', followers: 5400, picture: h.picture })
    expect(h.queryValues[0]).toContain('acc-1')
    expect(JSON.stringify(body)).not.toContain('SECRET-TOKEN')
    expect(h.fetched.every((u) => !u.includes('SECRET-TOKEN'))).toBe(true)
  })
  it('an unsafe username is never sent to Meta', async () => {
    h.hist = [{ n: 1, first_at: null, last_at: null, username: 'x){id}', contact_id: null }]
    const body = await (await call('c1')).json()
    expect(h.fetched).toHaveLength(0)
    expect(body.source).toBe('none')
    h.hist = [{ n: 4, first_at: new Date('2026-03-01'), last_at: new Date('2026-11-20'), username: 'shop.kerala', contact_id: null }]
  })
  it("another workspace's comment: not found", async () => {
    expect((await call('nope')).status).toBe(404)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Live post numbers for the Comments right rail: only this workspace's
 * comment; a number Meta did not give stays null (never a made-up 0); the
 * token goes in a header, never in the URL or the response.
 */

const h = vi.hoisted(() => ({
  comment: { channel: 'instagram', post_id: 'm1' } as Record<string, unknown> | null,
  calls: [] as Array<{ url: string; auth: string | null }>,
  insightsFail: false,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({ accountId: 'acc-1', userId: 'u-1', role: 'viewer' }),
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }))
vi.mock('@/lib/meta/social-messaging', () => ({ graphHost: () => 'https://graph.example' }))
vi.mock('@/lib/meta/social-comments', () => ({
  loadComment: async (acc: string, id: string) => (acc === 'acc-1' && id === 'c1' ? h.comment : null),
  channelAuth: async () => ({ token: 'SECRET-TOKEN' }),
  safeImageUrl: (v: unknown) => (typeof v === 'string' && v.startsWith('https://') ? v : null),
  safePermalink: (v: unknown) => (typeof v === 'string' ? v : null),
}))

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  h.calls.push({ url, auth: new Headers(init?.headers).get('Authorization') })
  if (url.includes('/insights')) {
    if (h.insightsFail) return new Response(JSON.stringify({ error: { message: 'no' } }), { status: 400 })
    return new Response(JSON.stringify({ data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'reach', values: [{ value: 700 }] }] }))
  }
  return new Response(JSON.stringify({ caption: 'Admissions open', media_type: 'IMAGE', media_url: 'https://cdn/x.jpg', like_count: 12, comments_count: 3, timestamp: '2026-11-01T10:00:00+0000' }))
})
vi.stubGlobal('fetch', fetchMock)

import { GET } from './route'

const call = (id: string) => GET(new Request('http://x'), { params: Promise.resolve({ id }) })

beforeEach(() => { h.calls = []; h.insightsFail = false })

describe('comment post stats', () => {
  it('real numbers; missing ones are null; token only in the header', async () => {
    h.comment = { channel: 'instagram', post_id: 'm-real' }
    const res = await call('c1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ caption: 'Admissions open', likes: 12, comments: 3, views: 900, reach: 700, picture: 'https://cdn/x.jpg' })
    expect(body.shares).toBeNull()
    expect(body.saves).toBeNull()
    expect(JSON.stringify(body)).not.toContain('SECRET-TOKEN')
    for (const c of h.calls) { expect(c.url).not.toContain('SECRET-TOKEN'); expect(c.auth).toBe('Bearer SECRET-TOKEN') }
  })
  it('insights refused: counts stay, insight numbers null', async () => {
    h.comment = { channel: 'instagram', post_id: 'm-noins' }
    h.insightsFail = true
    const body = await (await call('c1')).json()
    expect(body.likes).toBe(12)
    expect(body.views).toBeNull()
    expect(body.reach).toBeNull()
  })
  it("another workspace's comment: not found, Meta never called", async () => {
    expect((await call('other')).status).toBe(404)
    expect(h.calls).toHaveLength(0)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Facebook tab numbers: real ones from Meta; null (shown as "—") when Meta
 * did not give them — except shares, which Meta leaves out when nobody
 * shared (a real 0); the token only in the Authorization header; only this
 * workspace's Page; insights fall back to single metrics.
 */

const h = vi.hoisted(() => ({
  account: 'acc-1',
  configs: {} as Record<string, Array<Record<string, unknown>>>,
  queryValues: [] as unknown[][],
  calls: [] as Array<{ url: string; auth: string | null }>,
  countsRefused: false,
  insights: {} as Record<string, 'full' | 'views-only' | 'none'>,
  adAccounts: [] as Array<{ adAccountId: string; token: string; currency: string | null }>,
  ads: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({
    accountId: h.account, userId: 'u-1', role: 'owner',
    db: {
      $queryRaw: (_s: TemplateStringsArray, ...values: unknown[]) => {
        h.queryValues.push(values)
        return Promise.resolve(h.configs[values[0] as string] ?? [])
      },
    },
  }),
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response(null, { status: 429 }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ openStoredSecret: (v: string) => (v === 'enc' ? 'SECRET-TOKEN' : null), decrypt: (v: string) => v }))
vi.mock('@/lib/db', () => ({ prisma: { metaAdsConfig: { findUnique: async () => null } } }))
vi.mock('@/lib/ads/performance', () => ({ spendAccounts: async () => h.adAccounts }))
vi.mock('@/lib/meta/social-messaging', () => ({ graphHost: () => 'https://graph.facebook.com/v27.0', explainMetaError: () => 'Meta refused.' }))
vi.mock('@/lib/meta/social-insights', () => ({
  safeGraphUrl: (v: unknown) => (typeof v === 'string' && v.startsWith('https://graph.facebook.com/') ? v : null),
}))
vi.mock('@/lib/meta/social-comments', () => ({
  safeImageUrl: (v: unknown) => (typeof v === 'string' && v.startsWith('https://scontent.xx.fbcdn.net/') ? v : null),
  safePermalink: (v: unknown) => (typeof v === 'string' ? v : null),
}))

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
const PAGE = '5550001'

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  h.calls.push({ url, auth: new Headers(init?.headers).get('Authorization') })
  const u = new URL(url)
  if (u.pathname.includes('/act_')) return json({ data: h.ads })
  if (u.pathname.endsWith('/insights')) {
    const id = u.pathname.split('/').slice(-2)[0]
    const metric = u.searchParams.get('metric') ?? ''
    const mode = h.insights[id] ?? 'none'
    if (mode === 'none') return json({ error: { code: 100, message: 'no' } }, 400)
    if (mode === 'views-only' && metric.includes('post_total_media_view_unique')) return json({ error: { code: 100, message: 'no' } }, 400)
    const all: Record<string, number> = { post_media_view: 800, post_total_media_view_unique: 600 }
    return json({ data: metric.split(',').map((name) => ({ name, period: 'lifetime', values: [{ value: all[name] }] })) })
  }
  if (u.pathname.endsWith('/reactions')) return json({ data: [{ id: 'p1', name: 'Asha', type: 'LOVE' }] })
  if (u.pathname.endsWith('/posts')) {
    const fields = u.searchParams.get('fields') ?? ''
    if (fields.includes('reactions') && h.countsRefused) return json({ error: { code: 10, message: 'needs permission' } }, 403)
    return json({
      data: [
        { id: `${PAGE}_1`, message: 'Open day', created_time: '2026-11-01T10:00:00+0000', full_picture: 'https://scontent.xx.fbcdn.net/a.jpg', ...(fields.includes('reactions') ? { reactions: { summary: { total_count: 7 } }, comments: { summary: { total_count: 0 } }, shares: { count: 4 } } : {}) },
        { id: `${PAGE}_2`, message: 'No shares yet', created_time: '2026-10-01T10:00:00+0000', ...(fields.includes('reactions') ? { reactions: { summary: { total_count: 2 } }, comments: { summary: { total_count: 1 } } } : {}) },
      ],
    })
  }
  if ((u.searchParams.get('fields') ?? '').startsWith('about')) return json({ followers_count: 300, picture: { data: { url: 'https://scontent.xx.fbcdn.net/p.jpg' } } })
  return json({ id: PAGE, name: 'Acme Page' })
})
vi.stubGlobal('fetch', fetchMock)

import { GET } from './route'

const call = () => GET(new Request('http://x/api/social/facebook'))
let n = 0

beforeEach(() => {
  n++
  h.account = `acc-${n}`
  h.configs = { [h.account]: [{ access_token: 'enc', page_id: PAGE, status: 'connected' }] }
  h.queryValues = []
  h.calls = []
  h.countsRefused = false
  h.insights = {}
  h.adAccounts = []
  h.ads = []
})

describe('facebook tab numbers', () => {
  it('real counts; absent shares field is a real 0; missing insights are null', async () => {
    h.insights = { [`${PAGE}_1`]: 'full' }
    const res = await call()
    expect(res.status).toBe(200)
    const body = await res.json()
    const [a, b] = body.posts
    expect(a).toMatchObject({ likes: 7, comments: 0, shares: 4, views: 800, reach: 600, insights: true })
    expect(b).toMatchObject({ likes: 2, comments: 1, shares: 0, views: null, reach: null, insights: false })
    expect(a.reactions).toEqual([{ id: 'p1', name: 'Asha', type: 'LOVE' }])
    expect(body.page.fan_count).toBeNull()
    expect(body.page.followers_count).toBe(300)
  })

  it('counts refused: posts still listed, counts null — shares too (the field was not asked for)', async () => {
    h.countsRefused = true
    const body = await (await call()).json()
    expect(body.posts).toHaveLength(2)
    for (const p of body.posts) expect(p).toMatchObject({ likes: null, comments: null, shares: null })
  })

  it('token only in the Authorization header: never in a URL or the response', async () => {
    h.insights = { [`${PAGE}_1`]: 'full' }
    h.adAccounts = [{ adAccountId: '99999', token: 'ADS-TOKEN', currency: 'INR' }]
    const body = await (await call()).json()
    expect(h.calls.length).toBeGreaterThan(4)
    for (const c of h.calls) {
      expect(c.url).not.toContain('SECRET-TOKEN')
      expect(c.url).not.toContain('ADS-TOKEN')
      expect(c.url).not.toContain('access_token')
      expect(c.auth).toBe(c.url.includes('/act_') ? 'Bearer ADS-TOKEN' : 'Bearer SECRET-TOKEN')
    }
    expect(JSON.stringify(body)).not.toContain('TOKEN')
  })

  it("only this workspace's Page; another workspace gets not-connected and Meta is never called", async () => {
    await call()
    expect(h.queryValues[0]).toEqual([h.account])
    h.calls = []
    h.account = 'acc-other'
    expect((await call()).status).toBe(404)
    expect(h.calls).toHaveLength(0)
  })

  it('a rejected insights metric falls back to single metrics', async () => {
    h.insights = { [`${PAGE}_1`]: 'views-only' }
    const body = await (await call()).json()
    expect(body.posts[0]).toMatchObject({ views: 800, reach: null, insights: true })
    const tried = h.calls.filter((c) => c.url.includes(`/${PAGE}_1/insights`)).map((c) => new URL(c.url).searchParams.get('metric'))
    expect(tried).toEqual(['post_media_view,post_total_media_view_unique', 'post_media_view', 'post_total_media_view_unique'])
  })

  it("boosted post marked with spend; dark ads of this Page listed, other Pages' ads ignored", async () => {
    h.adAccounts = [{ adAccountId: '99999', token: 'ADS-TOKEN', currency: 'INR' }]
    h.ads = [
      { id: 'a1', effective_status: 'ACTIVE', creative: { effective_object_story_id: `${PAGE}_1` }, insights: { data: [{ spend: '100', reach: '2000', clicks: '30', impressions: '5000' }] } },
      { id: 'a2', effective_status: 'PAUSED', creative: { effective_object_story_id: `${PAGE}_1` }, insights: { data: [{ spend: '50.25', reach: '1000', clicks: '10', impressions: '2500' }] } },
      { id: 'a3', name: 'Dark ad', effective_status: 'ACTIVE', creative: { effective_object_story_id: `${PAGE}_9`, body: 'Ad only' }, insights: { data: [{ spend: '20', reach: '500', clicks: '4', impressions: '900' }] } },
      { id: 'a4', effective_status: 'ACTIVE', creative: { effective_object_story_id: '7770001_3' } },
    ]
    const body = await (await call()).json()
    expect(body.posts[0].ad).toEqual({ ad_count: 2, active: true, spend: 150.25, reach: 3000, clicks: 40, impressions: 7500, currency: 'INR' })
    expect(body.posts[1].ad).toBeNull()
    expect(body.ad_only.map((x: { key: string }) => x.key)).toEqual([`${PAGE}_9`])
    expect(body.ad_only[0]).toMatchObject({ name: 'Dark ad', text: 'Ad only', spend: 20, clicks: 4 })
  })

  it('no ad account: a plain note, not a failure', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ads).toEqual({ status: 'not_connected', message: expect.stringMatching(/No ad account/) })
    expect(body.ad_only).toEqual([])
  })
})

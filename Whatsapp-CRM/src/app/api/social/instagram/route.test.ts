import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Instagram tab numbers: real ones from Meta, null (shown as "—") when Meta
 * did not give them — never a made-up 0; the token only in the
 * Authorization header; only this workspace's connection; the insights
 * call falls back to a smaller metric set; promoted posts carry ad numbers.
 */

const h = vi.hoisted(() => ({
  account: 'acc-1',
  configs: {} as Record<string, Array<Record<string, unknown>>>,
  queryValues: [] as unknown[][],
  calls: [] as Array<{ url: string; auth: string | null }>,
  insights: {} as Record<string, 'full' | 'small-only' | 'none'>,
  adAccounts: [] as Array<{ adAccountId: string; token: string; currency: string | null }>,
  ads: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({
    accountId: h.account, userId: 'u-1', role: 'owner',
    db: { $queryRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.queryValues.push(values); return h.configs[values[0] as string] ?? [] } },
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
  safeImageUrl: (v: unknown) => (typeof v === 'string' && v.startsWith('https://scontent.cdninstagram.com/') ? v : null),
  safePermalink: (v: unknown) => (typeof v === 'string' ? v : null),
}))

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  h.calls.push({ url, auth: new Headers(init?.headers).get('Authorization') })
  const u = new URL(url)
  if (u.pathname.includes('/act_')) return json({ data: h.ads })
  if (u.pathname.endsWith('/insights')) {
    const id = u.pathname.split('/').slice(-2)[0]
    const metric = u.searchParams.get('metric') ?? ''
    const mode = h.insights[id] ?? 'none'
    if (mode === 'none') return json({ error: { code: 100, message: 'unsupported' } }, 400)
    if (mode === 'small-only' && metric.includes('views')) return json({ error: { code: 100, message: 'views not supported' } }, 400)
    const all: Record<string, number> = { views: 900, reach: 700, saved: 5, shares: 3, total_interactions: 40 }
    return json({ data: metric.split(',').map((name) => ({ name, values: [{ value: all[name] }] })) })
  }
  if (u.searchParams.get('after') === 'X') return json({ data: [] })
  if (u.pathname.endsWith('/media')) {
    return json({
      data: [
        { id: '111', caption: 'Admissions open', media_type: 'IMAGE', media_url: 'https://scontent.cdninstagram.com/a.jpg', permalink: 'https://www.instagram.com/p/a', timestamp: '2026-11-01T10:00:00+0000', like_count: 12, comments_count: 0 },
        { id: '222', media_type: 'VIDEO', thumbnail_url: 'https://evil.example/x.jpg', permalink: 'https://www.instagram.com/p/b', timestamp: '2026-10-01T10:00:00+0000' },
      ],
      paging: { next: 'https://graph.facebook.com/v27.0/1784/media?after=X&access_token=LEAKED' },
    })
  }
  return json({ id: '1784', username: 'acme', name: 'Acme', followers_count: 1500, profile_picture_url: 'https://scontent.cdninstagram.com/p.jpg' })
})
vi.stubGlobal('fetch', fetchMock)

import { GET } from './route'

const call = () => GET(new Request('http://x/api/social/instagram'))
let n = 0

beforeEach(() => {
  // A fresh workspace each test, so the 10-minute cache never leaks between tests.
  n++
  h.account = `acc-${n}`
  h.configs = { [h.account]: [{ access_token: 'enc', instagram_account_id: '1784', status: 'connected' }] }
  h.queryValues = []
  h.calls = []
  h.insights = {}
  h.adAccounts = []
  h.ads = []
})

describe('instagram tab numbers', () => {
  it('a number Meta did not give is null, never 0; a real 0 stays 0', async () => {
    h.insights = { '111': 'full' }
    const res = await call()
    expect(res.status).toBe(200)
    const body = await res.json()
    const [a, b] = body.media
    expect(a).toMatchObject({ likes: 12, comments: 0, views: 900, reach: 700, saves: 5, shares: 3, total_interactions: 40, insights: true })
    // Hidden like count, no insights: unknown, not zero.
    expect(b).toMatchObject({ likes: null, comments: null, views: null, reach: null, saves: null, shares: null, total_interactions: null, insights: false })
    expect(b.picture).toBeNull() // not a Meta CDN
    expect(body.profile.follows_count).toBeNull()
    expect(body.profile.followers_count).toBe(1500)
  })

  it('token only in the Authorization header: never in a URL or the response', async () => {
    h.insights = { '111': 'full', '222': 'full' }
    h.adAccounts = [{ adAccountId: '99999', token: 'ADS-TOKEN', currency: 'INR' }]
    const body = await (await call()).json()
    expect(h.calls.length).toBeGreaterThan(3)
    for (const c of h.calls) {
      expect(c.url).not.toContain('SECRET-TOKEN')
      expect(c.url).not.toContain('ADS-TOKEN')
      expect(c.url).not.toContain('access_token')
      expect(c.auth).toBe(c.url.includes('/act_') ? 'Bearer ADS-TOKEN' : 'Bearer SECRET-TOKEN')
    }
    // The echoed token in Meta's paging link was stripped before following it.
    expect(h.calls.some((c) => c.url.includes('after=X'))).toBe(true)
    const text = JSON.stringify(body)
    expect(text).not.toContain('SECRET-TOKEN')
    expect(text).not.toContain('ADS-TOKEN')
    expect(text).not.toContain('LEAKED')
  })

  it("only this workspace's connection; another workspace gets not-connected and Meta is never called", async () => {
    await call()
    expect(h.queryValues[0]).toEqual([h.account])
    h.calls = []
    h.account = 'acc-other'
    const res = await call()
    expect(res.status).toBe(404)
    expect(h.calls).toHaveLength(0)
  })

  it('a rejected metric falls back to a smaller set instead of losing every number', async () => {
    h.insights = { '111': 'small-only' }
    const body = await (await call()).json()
    expect(body.media[0]).toMatchObject({ views: null, reach: 700, saves: 5, shares: 3, total_interactions: 40, insights: true })
    const tried = h.calls.filter((c) => c.url.includes('/111/insights')).map((c) => new URL(c.url).searchParams.get('metric'))
    expect(tried).toEqual(['views,reach,saved,shares,total_interactions', 'reach,saved,shares,total_interactions'])
  })

  it('no ad account: a plain note, posts still load', async () => {
    const body = await (await call()).json()
    expect(body.ads.status).toBe('not_connected')
    expect(body.ads.message).toMatch(/No ad account/)
    expect(body.media).toHaveLength(2)
    expect(body.media[0].ad).toBeNull()
  })

  it('promoted posts carry spend / reach / clicks; ad-only Instagram ads are not listed (cannot be tied to this account)', async () => {
    h.adAccounts = [{ adAccountId: '99999', token: 'ADS-TOKEN', currency: 'INR' }]
    h.ads = [
      { id: 'ad1', name: 'Boost', effective_status: 'ACTIVE', creative: { effective_instagram_media_id: '111' }, insights: { data: [{ spend: '250.50', reach: '4000', clicks: '120', impressions: '9000', account_currency: 'INR' }] } },
      { id: 'ad2', name: 'Dark', effective_status: 'PAUSED', creative: { effective_instagram_media_id: '333', body: 'Only as an ad' } },
    ]
    const body = await (await call()).json()
    expect(body.ads.status).toBe('ok')
    expect(body.media[0].ad).toEqual({ ad_count: 1, active: true, spend: 250.5, reach: 4000, clicks: 120, impressions: 9000, currency: 'INR' })
    expect(body.media[1].ad).toBeNull()
    // An ad account can run other brands' Instagram ads (agencies): an ad
    // whose media is not among this account's posts is never shown here.
    expect(body.ad_only).toEqual([])
    expect(JSON.stringify(body)).not.toContain('Only as an ad')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Finding a website's pages: admins only, rate limited, own account's entries only. */

const h = vi.hoisted(() => ({
  role: 'admin',
  limited: false,
  asked: [] as string[],
  existingWhere: null as unknown,
  fail: null as string | null,
  raw: null as string | null,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'agent') throw Object.assign(new Error('Forbidden'), { status: 403 })
    return { userId: 'u1', accountId: 'acc-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { knowledgeSitePages: { limit: 10, windowMs: 600_000 } },
  checkRateLimit: () => ({ success: !h.limited, remaining: 0, reset: 0, limit: 10 }),
  rateLimitResponse: () => Response.json({ error: 'Too many requests' }, { status: 429 }),
}))
vi.mock('@/lib/ai/site-pages', async (orig) => {
  const real = await orig<typeof import('@/lib/ai/site-pages')>()
  return {
  ...real,
  findSitePages: async (url: string) => {
    h.asked.push(url)
    if (h.fail) throw new real.SitePagesError(h.fail)
    if (h.raw) throw new Error(h.raw)
    return { pages: ['https://shop.com/', 'https://shop.com/about'], capped: false }
  },
  }
})
vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findMany: async (args: { where: unknown }) => {
        h.existingWhere = args.where
        return [{ source_url: 'http://www.shop.com/about/' }]
      },
    },
  },
}))

import { POST } from './route'

const post = (body: unknown) => POST(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }))
beforeEach(() => { h.role = 'admin'; h.limited = false; h.asked = []; h.existingWhere = null; h.fail = null; h.raw = null })

describe('/api/ai-knowledge/site-pages', () => {
  it('an agent cannot use it', async () => {
    h.role = 'agent'
    expect((await post({ url: 'https://shop.com' })).status).toBe(403)
    expect(h.asked).toHaveLength(0)
  })

  it('is rate limited before anything is fetched', async () => {
    h.limited = true
    expect((await post({ url: 'https://shop.com' })).status).toBe(429)
    expect(h.asked).toHaveLength(0)
  })

  it('needs a URL string of sane length', async () => {
    for (const bad of [{}, { url: 5 }, { url: '' }, { url: 'https://a.com/' + 'x'.repeat(3000) }, null]) {
      expect((await post(bad)).status).toBe(400)
    }
    expect(h.asked).toHaveLength(0)
  })

  it("lists the pages and marks those already in this account's knowledge", async () => {
    const res = await post({ url: 'https://shop.com', account_id: 'other' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      pages: [
        { url: 'https://shop.com/', already: false },
        { url: 'https://shop.com/about', already: true },
      ],
      capped: false,
    })
    expect(h.existingWhere).toMatchObject({ account_id: 'acc-1' })
  })

  it('a bare domain gets https:// added before the lookup', async () => {
    expect((await post({ url: 'shop.com' })).status).toBe(200)
    expect(h.asked).toEqual(['https://shop.com'])
  })

  it('a raw network error is not shown to the user', async () => {
    h.raw = 'getaddrinfo ENOTFOUND internal-host.corp:5432 URL'
    const res = await post({ url: 'https://shop.com' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Could not read that website. Check the address and try again.')
  })

  it('a site without a sitemap gets the plain message back', async () => {
    h.fail = 'This website has no sitemap we could read. Add its pages one at a time instead.'
    const res = await post({ url: 'https://shop.com' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/no sitemap/)
  })
})

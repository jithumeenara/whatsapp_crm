import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { findSitePages, pageKey, SitePagesError } from '@/lib/ai/site-pages'

/**
 * POST /api/ai-knowledge/site-pages   { url }
 *   → { pages: [{ url, already }], capped }
 *
 * Lists a website's pages from its sitemap (lib/ai/site-pages.ts) so the
 * Training tab can offer "add the whole website". Stores nothing: the
 * chosen pages are then added one by one through POST /api/ai-knowledge.
 * `already` marks pages this account has already added. Admin only, like
 * adding knowledge; rate limited per account because this server makes
 * the requests.
 */

export const dynamic = 'force-dynamic'

const MAX_URL = 2048

export async function POST(req: Request) {
  let accountId: string
  try {
    accountId = (await requireRole('admin')).accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const limit = checkRateLimit(`ai:sitePages:${accountId}`, RATE_LIMITS.knowledgeSitePages)
  if (!limit.success) return rateLimitResponse(limit)

  const body = (await req.json().catch(() => null)) as { url?: unknown } | null
  let url = typeof body?.url === 'string' ? body.url.trim() : ''
  if (!url || url.length > MAX_URL) {
    return NextResponse.json({ error: 'Enter the website address, for example https://example.com.' }, { status: 400 })
  }
  // "example.com" typed without a scheme means the https site.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`

  let found: Awaited<ReturnType<typeof findSitePages>>
  try {
    found = await findSitePages(url)
  } catch (err) {
    // The site's own problems and the address check are plain words;
    // anything else (network, timeout, size) is summarised, detail in the log.
    const msg = err instanceof Error ? err.message : ''
    console.warn('[ai-knowledge/site-pages] not read:', msg)
    const plain =
      err instanceof SitePagesError ? msg
      : /^base_url /.test(msg) ? msg.replace(/^base_url/, 'The address')
      : 'Could not read that website. Check the address and try again.'
    return NextResponse.json({ error: plain }, { status: 400 })
  }

  // Compared by page, not by exact text: an entry added as
  // "http://shop.com/about" is the sitemap's "https://www.shop.com/about/".
  const existing = await prisma.aiKnowledgeItem.findMany({
    where: { account_id: accountId, kind: 'website', source_url: { not: null } },
    select: { source_url: true },
    take: 5000,
  })
  const have = new Set(existing.map((e) => pageKey(e.source_url ?? '')))
  return NextResponse.json({
    pages: found.pages.map((p) => ({ url: p, already: have.has(pageKey(p)) })),
    capped: found.capped,
  })
}

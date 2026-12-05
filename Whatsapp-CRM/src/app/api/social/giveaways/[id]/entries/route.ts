import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { checkRateLimit } from '@/lib/rate-limit'
import { frozenEntries, getGiveaway, PAGE_SIZE, previewEntries, reasonCounts } from '@/lib/meta/giveaway'
import { giveawayError, isGiveawayId, notFound } from '../../respond'

const FILTERS = ['all', 'eligible', 'excluded'] as const
type Filter = (typeof FILTERS)[number]

/**
 * GET ?page=0&filter=all|eligible|excluded (viewer+) — who qualifies and
 * why not. A draft is a live preview (nothing saved); a closed or drawn
 * giveaway shows the frozen list. Display names only, never Meta ids.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const sp = new URL(req.url).searchParams
    const page = Math.min(Math.max(Number.parseInt(sp.get('page') ?? '0', 10) || 0, 0), 10_000)
    const f = sp.get('filter') ?? 'all'
    const filter: Filter = (FILTERS as readonly string[]).includes(f) ? (f as Filter) : 'all'

    const g = await getGiveaway(prisma, ctx.accountId, id)
    if (!g) return notFound()
    if (g.status !== 'draft') {
      const { rows, counts } = await frozenEntries(ctx.accountId, id, page, filter)
      return NextResponse.json({ preview: false, page, page_size: PAGE_SIZE, rows, counts })
    }
    // A draft's preview re-reads every comment on the post: keep it bounded.
    if (!checkRateLimit(`giveaway-preview:${ctx.accountId}`, { limit: 30, windowMs: 60_000 }).success) {
      return NextResponse.json({ error: 'Too many checks. Try again in a minute.' }, { status: 429 })
    }
    const all = await previewEntries(ctx.accountId, id)
    const picked = filter === 'eligible' ? all.filter((r) => r.eligible) : filter === 'excluded' ? all.filter((r) => !r.eligible) : all
    const rows = picked
      .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
      .map((r) => ({ display: r.display, at: r.first_comment_at.toISOString(), eligible: r.eligible, reason: r.reason }))
    return NextResponse.json({ preview: true, page, page_size: PAGE_SIZE, rows, counts: reasonCounts(all) })
  } catch (err) {
    return giveawayError(err, 'entries')
  }
}

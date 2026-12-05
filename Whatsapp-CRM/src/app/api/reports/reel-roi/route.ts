import { NextRequest, NextResponse } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { businessTimezone } from '@/lib/ai/human-date'
import { prisma } from '@/lib/db'
import { cleanCurrency } from '@/lib/ai/fx'
import { resolvePeriod, type PeriodInput } from '@/lib/reports/period'
import { loadLedger, MAX_POSTS, type Channel } from '@/lib/reports/reel-roi'
import { loadReelMeta } from '@/lib/reports/reel-roi-meta'

export const dynamic = 'force-dynamic'

/** A load runs six queries and may ask Meta for up to ~100 numbers (cached 10 min). */
const LIMIT = { limit: 20, windowMs: 60_000 }

/**
 * GET /api/reports/reel-roi?period=today|week|month|custom&from=&to=&channel=all|instagram|facebook&limit=1..100&refresh=1
 *
 * The Reel ROI ledger: each Instagram / Facebook post from views to money
 * (src/lib/reports/reel-roi.ts explains every number and the
 * first-comment attribution). Supervisors and above with the Reports page,
 * like the other money reports. The account comes from the session only.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/reports')
    const rl = checkRateLimit(`reel-roi:${ctx.userId}`, LIMIT)
    if (!rl.success) return rateLimitResponse(rl)

    const q = req.nextUrl.searchParams
    const kind = q.get('period') ?? 'month'
    let input: PeriodInput
    if (kind === 'custom') input = { kind, from: (q.get('from') ?? '').slice(0, 10), to: (q.get('to') ?? '').slice(0, 10) }
    else if (kind === 'today' || kind === 'week' || kind === 'month') input = { kind }
    else return NextResponse.json({ error: 'Choose today, this week, this month or your own dates.' }, { status: 400 })

    const ch = q.get('channel') ?? 'all'
    if (ch !== 'all' && ch !== 'instagram' && ch !== 'facebook') {
      return NextResponse.json({ error: 'Choose all channels, Instagram or Facebook.' }, { status: 400 })
    }
    const channel: Channel | null = ch === 'all' ? null : ch
    const rawLimit = q.get('limit')
    const limit = rawLimit === null ? MAX_POSTS : Number(rawLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_POSTS) {
      return NextResponse.json({ error: `Show between 1 and ${MAX_POSTS} posts.` }, { status: 400 })
    }

    const tz = await businessTimezone(ctx.accountId)
    const period = resolvePeriod(input, new Date(), tz)
    if (!period) return NextResponse.json({ error: 'Choose a start and end date in order, up to one year apart.' }, { status: 400 })

    const account = await prisma.account.findUnique({ where: { id: ctx.accountId }, select: { default_currency: true } }).catch(() => null)
    const currency = cleanCurrency(account?.default_currency)
    const notes: string[] = []
    const ledger = await loadLedger({
      accountId: ctx.accountId, from: period.from, to: period.to, channel, limit, currency,
      meta: async (commented) => {
        const m = await loadReelMeta({ accountId: ctx.accountId, from: period.from, to: period.to, channel, commented, refresh: q.get('refresh') === '1' })
        notes.push(...m.notes)
        return m.map
      },
    })

    return NextResponse.json({
      period: { kind: period.kind, firstDay: period.firstDay, lastDay: period.lastDay, from: period.from.toISOString(), to: period.to.toISOString(), timeZone: tz },
      attribution: 'first_comment',
      notes,
      ...ledger,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

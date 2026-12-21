import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { costDisplayFor, toDisplayAmount } from '@/lib/ai/cost-display'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { businessTimezone } from '@/lib/ai/human-date'
import { dayStartIso } from '@/lib/audit/zoned'
import { zoneForSql } from '@/lib/reports/summary'

/**
 * Everything the Usage tab renders, in one round trip: headline totals
 * for the window, the same totals for the window before it (so "vs
 * previous period" is a real comparison rather than a decorative
 * arrow), a daily series for the trend chart, a per-feature breakdown,
 * and the most recent calls.
 *
 * One request rather than five because these all describe the same
 * window — five endpoints would let the tiles and the chart disagree
 * with each other if a call landed between them.
 */

export const dynamic = 'force-dynamic'

const ALLOWED_DAYS = [7, 30, 90] as const

interface Totals {
  requests: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  cost_usd: number
  /** In the business currency, tax included (cost-display.ts). */
  cost_local: number
  errors: number
}

function emptyTotals(): Totals {
  return { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: 0, cost_local: 0, errors: 0 }
}

let cacheQueryWarned = false

export async function GET(req: Request) {
  let accountId: string
  let userId: string
  try {
    // Usage is spend data. Same 'admin' floor as the rest of the AI
    // section's read paths, not the 'viewer' floor used for content.
    const ctx = await requireRole('admin')
    accountId = ctx.accountId
    userId = ctx.userId
  } catch (err) {
    return toErrorResponse(err)
  }
  // Each load runs about eight queries.
  const limit = checkRateLimit(`ai-usage:${userId}`, { limit: 60, windowMs: 60_000 })
  if (!limit.success) return rateLimitResponse(limit)

  // Days and months are cut in the business's own zone, never the server's.
  const timeZone = await businessTimezone(accountId)
  // The zone as this server's Postgres reads it (it rejects some old names).
  const zone = await zoneForSql(prisma, timeZone)

  const url = new URL(req.url)
  const requestedDays = Number(url.searchParams.get('days') ?? '30')
  const days = (ALLOWED_DAYS as readonly number[]).includes(requestedDays) ? requestedDays : 30

  // The Recent list has its own filter, independent of the window above.
  // The charts answer "what has this been costing lately"; the list
  // answers "what did we spend in September", and those are different
  // questions that want different bounds.
  //
  // Anything unparseable is ignored rather than rejected: a bad value in
  // a query string should show the default view, not an error page.
  const monthParam = url.searchParams.get('month') ?? ''
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(monthParam)
  const monthNo = monthMatch ? Number(monthMatch[2]) : 0
  const validMonth = monthMatch !== null && monthNo >= 1 && monthNo <= 12
  const monthStartIso = validMonth ? dayStartIso(`${monthMatch![1]}-${monthMatch![2]}-01`, timeZone) : null
  const nextMonthKey = validMonth
    ? monthNo === 12
      ? `${Number(monthMatch![1]) + 1}-01-01`
      : `${monthMatch![1]}-${String(monthNo + 1).padStart(2, '0')}-01`
    : null
  const monthEndIso = nextMonthKey ? dayStartIso(nextMonthKey, timeZone) : null
  const monthStart = monthStartIso ? new Date(monthStartIso) : null
  const monthEnd = monthEndIso ? new Date(monthEndIso) : null

  const now = new Date()
  const windowStart = new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
  const previousStart = new Date(now.getTime() - days * 2 * 24 * 60 * 60 * 1000)

  const [current, previous, byFeature, daily, recent] = await Promise.all([
    prisma.aiUsageEvent.aggregate({
      where: { account_id: accountId, created_at: { gte: windowStart } },
      _count: { _all: true },
      _sum: { input_tokens: true, output_tokens: true, total_tokens: true, cost_usd: true },
    }),
    prisma.aiUsageEvent.aggregate({
      where: { account_id: accountId, created_at: { gte: previousStart, lt: windowStart } },
      _count: { _all: true },
      _sum: { input_tokens: true, output_tokens: true, total_tokens: true, cost_usd: true },
    }),
    prisma.aiUsageEvent.groupBy({
      by: ['feature'],
      where: { account_id: accountId, created_at: { gte: windowStart } },
      _count: { _all: true },
      _sum: { total_tokens: true, cost_usd: true },
    }),
    // Grouped in SQL rather than in JS: pulling every event back just to
    // bucket it by day would mean shipping the whole window over the
    // wire for a chart with at most 90 points.
    prisma.$queryRaw<Array<{ day: Date; requests: bigint; input_tokens: bigint; output_tokens: bigint; cost_usd: Prisma.Decimal }>>(
      Prisma.sql`
        SELECT date_trunc('day', created_at AT TIME ZONE ${zone}) AS day,
               COUNT(*)                      AS requests,
               COALESCE(SUM(input_tokens), 0)  AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cost_usd), 0)      AS cost_usd
        FROM ai_usage_events
        WHERE account_id = ${accountId}::uuid AND created_at >= ${windowStart}
        GROUP BY 1
        ORDER BY 1 ASC
      `,
    ),
    prisma.aiUsageEvent.findMany({
      where: {
        account_id: accountId,
        ...(monthStart && monthEnd ? { created_at: { gte: monthStart, lt: monthEnd } } : {}),
      },
      orderBy: { created_at: 'desc' },
      // Ten was enough to prove the tab worked and not enough to answer
      // "what did we spend this on". The window above already bounds
      // this; the list should cover it.
      take: 200,
      select: {
        id: true, created_at: true, feature: true, model: true, input_tokens: true,
        output_tokens: true, cost_usd: true, status: true, error: true, latency_ms: true,
      },
    }),
  ])

  // Which months this account has anything in, newest first, so the
  // filter offers only months that exist. Two years is more than anyone
  // scrolls and keeps the dropdown a dropdown.
  const months = await prisma.$queryRaw<Array<{ month: string }>>(
    Prisma.sql`
      SELECT DISTINCT to_char(created_at AT TIME ZONE ${zone}, 'YYYY-MM') AS month
      FROM ai_usage_events
      WHERE account_id = ${accountId}::uuid
      ORDER BY 1 DESC
      LIMIT 24
    `,
  )

  // How much input Google reused from its cache (migration 241), counted
  // only over calls that recorded the figure. Its own query, with plain SQL:
  // a server that has not run the migration shows no share, not an error.
  const cache = await prisma
    .$queryRaw<Array<{ calls: bigint; input_tokens: bigint; cached_input_tokens: bigint }>>(
      Prisma.sql`
        SELECT COUNT(*)                                AS calls,
               COALESCE(SUM(input_tokens), 0)          AS input_tokens,
               COALESCE(SUM(cached_input_tokens), 0)   AS cached_input_tokens
        FROM ai_usage_events
        WHERE account_id = ${accountId}::uuid AND created_at >= ${windowStart}
          AND cached_input_tokens IS NOT NULL
      `,
    )
    .then((rows) => {
      const r = rows[0]
      const calls = Number(r?.calls ?? 0)
      const input = Number(r?.input_tokens ?? 0)
      const cached = Math.min(Number(r?.cached_input_tokens ?? 0), input)
      return { calls, input_tokens: input, cached_input_tokens: cached, share: input > 0 ? Number((cached / input).toFixed(4)) : null }
    })
    .catch((err: unknown) => {
      if (!cacheQueryWarned) {
        cacheQueryWarned = true
        console.warn('[ai-usage] cache share not available (migration 241 not run?):', err instanceof Error ? err.message : err)
      }
      return null
    })

  const [currentErrors, previousErrors] = await Promise.all([
    prisma.aiUsageEvent.count({ where: { account_id: accountId, created_at: { gte: windowStart }, status: 'error' } }),
    prisma.aiUsageEvent.count({
      where: { account_id: accountId, created_at: { gte: previousStart, lt: windowStart }, status: 'error' },
    }),
  ])

  // Shown in the business's own currency at today's rate, with the tax on
  // the provider's bill (Settings: tax %), so the tab reads like the bill.
  const display = await costDisplayFor(accountId)
  const local = (usd: number) => Number(toDisplayAmount(usd, display).toFixed(4))

  const toTotals = (
    agg: typeof current,
    errors: number,
  ): Totals => ({
    requests: agg._count._all,
    input_tokens: agg._sum.input_tokens ?? 0,
    output_tokens: agg._sum.output_tokens ?? 0,
    total_tokens: agg._sum.total_tokens ?? 0,
    cost_usd: Number(agg._sum.cost_usd ?? 0),
    cost_local: local(Number(agg._sum.cost_usd ?? 0)),
    errors,
  })

  return NextResponse.json({
    days,
    totals: current._count._all > 0 ? toTotals(current, currentErrors) : emptyTotals(),
    previous_totals: previous._count._all > 0 ? toTotals(previous, previousErrors) : emptyTotals(),
    by_feature: byFeature
      .map((f) => ({
        feature: f.feature,
        requests: f._count._all,
        total_tokens: f._sum.total_tokens ?? 0,
        cost_usd: Number(f._sum.cost_usd ?? 0),
        cost_local: local(Number(f._sum.cost_usd ?? 0)),
      }))
      .sort((a, b) => b.requests - a.requests),
    // bigint from COUNT/SUM doesn't survive JSON.stringify — converted
    // here rather than letting the route throw on serialization.
    daily: daily.map((d) => ({
      day: d.day.toISOString().slice(0, 10),
      requests: Number(d.requests),
      input_tokens: Number(d.input_tokens),
      output_tokens: Number(d.output_tokens),
      cost_usd: Number(d.cost_usd),
      cost_local: local(Number(d.cost_usd)),
    })),
    recent: recent.map((r) => ({
      ...r,
      cost_usd: Number(r.cost_usd),
      cost_local: local(Number(r.cost_usd)),
      created_at: r.created_at.toISOString(),
    })),
    cache,
    recent_months: months.map((m) => m.month),
    recent_month: monthMatch ? monthParam : null,
    // How the figures were converted, sent with them so the tab can say
    // so instead of presenting an estimate as though Google had billed it.
    currency: display.currency,
    rate: display.rate,
    rate_source: display.rateSource,
    rate_fetched_at: display.rateFetchedAt ? display.rateFetchedAt.toISOString() : null,
    tax_percent: display.taxPercent,
  })
}

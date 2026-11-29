import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { zoneForSql } from '@/lib/reports/summary'

/**
 * GET /api/social/comments/stats — the Comments KPI strip, this workspace only:
 * awaiting reply (and the oldest wait), median first reply over 7 days,
 * open questions, hidden this week (by rules / by the team), negative this
 * week, and a 7-day count per day for each sparkline. Numbers only.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const since = new Date(Date.now() - 7 * 24 * 3600_000)
    const basic = await prisma.$queryRaw<Array<{ awaiting: number; oldest: Date | null }>>`
      SELECT count(*)::int AS awaiting, min(commented_at) AS oldest
      FROM social_comments
      WHERE account_id = ${ctx.accountId}::uuid AND deleted_at IS NULL AND status = 'open' AND is_hidden = false`.catch(() => [])
    // Days are the business's calendar days (bug rule 10), not the server's.
    const tz = await businessTimezone(ctx.accountId)
    const zone = await zoneForSql(prisma, tz)
    const daily = await prisma.$queryRaw<Array<{ day: string; comments: number }>>`
      SELECT to_char(date_trunc('day', commented_at AT TIME ZONE ${zone}), 'YYYY-MM-DD') AS day, count(*)::int AS comments
      FROM social_comments
      WHERE account_id = ${ctx.accountId}::uuid AND commented_at >= ${since}
      GROUP BY 1 ORDER BY 1`.catch(() => [])

    let rich: { median_first_min: number | null; questions: number; hidden_rules: number; hidden_team: number; negative: number
      median_first_min_prev: number | null; answered_last_hour: number; positive_pct: number | null; positive_pct_prev: number | null } | null = null
    try {
      const r = await prisma.$queryRaw<Array<{ median_first_min: number | null; questions: number; hidden_total: number; negative: number }>>`
        SELECT
          percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_response_at - commented_at)) / 60)
            FILTER (WHERE first_response_at IS NOT NULL AND commented_at >= ${since})::float AS median_first_min,
          count(*) FILTER (WHERE status = 'open' AND is_hidden = false AND deleted_at IS NULL AND (intent = 'question' OR text LIKE '%?%'))::int AS questions,
          count(*) FILTER (WHERE is_hidden = true AND updated_at >= ${since})::int AS hidden_total,
          count(*) FILTER (WHERE sentiment = 'negative' AND commented_at >= ${since})::int AS negative
        FROM social_comments WHERE account_id = ${ctx.accountId}::uuid`
      const byRules = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(DISTINCT comment_id)::int AS n FROM comment_rule_runs
        WHERE account_id = ${ctx.accountId}::uuid AND action = 'hide' AND observed = false AND undone_at IS NULL AND created_at >= ${since}`
      const prevSince = new Date(since.getTime() - 7 * 24 * 3600_000)
      const extra = await prisma.$queryRaw<Array<{ median_prev: number | null; answered_hour: number; read_now: number; pos_now: number; read_prev: number; pos_prev: number }>>`
        SELECT
          percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (first_response_at - commented_at)) / 60)
            FILTER (WHERE first_response_at IS NOT NULL AND commented_at >= ${prevSince} AND commented_at < ${since})::float AS median_prev,
          count(*) FILTER (WHERE first_response_at > now() - interval '1 hour')::int AS answered_hour,
          count(*) FILTER (WHERE sentiment IS NOT NULL AND commented_at >= ${since})::int AS read_now,
          count(*) FILTER (WHERE sentiment = 'positive' AND commented_at >= ${since})::int AS pos_now,
          count(*) FILTER (WHERE sentiment IS NOT NULL AND commented_at >= ${prevSince} AND commented_at < ${since})::int AS read_prev,
          count(*) FILTER (WHERE sentiment = 'positive' AND commented_at >= ${prevSince} AND commented_at < ${since})::int AS pos_prev
        FROM social_comments WHERE account_id = ${ctx.accountId}::uuid`
      const e = extra[0]
      const pct = (a: number, b: number) => (b >= 5 ? Math.round((a / b) * 100) : null)
      const total = r[0]?.hidden_total ?? 0
      const rules = Math.min(total, byRules[0]?.n ?? 0)
      rich = {
        median_first_min: r[0]?.median_first_min == null ? null : Math.round(Number(r[0].median_first_min)),
        questions: r[0]?.questions ?? 0,
        hidden_rules: rules,
        hidden_team: total - rules,
        negative: r[0]?.negative ?? 0,
        median_first_min_prev: e?.median_prev == null ? null : Math.round(Number(e.median_prev)),
        answered_last_hour: e?.answered_hour ?? 0,
        positive_pct: e ? pct(e.pos_now, e.read_now) : null,
        positive_pct_prev: e ? pct(e.pos_prev, e.read_prev) : null,
      }
    } catch {
      rich = null // migration 184 not run yet
    }

    // 7 points, oldest first, zero-filled.
    const days: Array<{ day: string; comments: number }> = []
    for (let i = 6; i >= 0; i--) {
      const d = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - i * 24 * 3600_000))
      days.push({ day: d, comments: daily.find((x) => x.day === d)?.comments ?? 0 })
    }
    return NextResponse.json({
      awaiting: basic[0]?.awaiting ?? 0,
      oldest_waiting_at: basic[0]?.oldest ?? null,
      ...(rich ?? { median_first_min: null, questions: null, hidden_rules: null, hidden_team: null, negative: null, median_first_min_prev: null, answered_last_hour: null, positive_pct: null, positive_pct_prev: null }),
      daily: days,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

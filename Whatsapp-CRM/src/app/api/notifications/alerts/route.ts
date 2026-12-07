import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { businessTimezone, humanDate } from '@/lib/ai/human-date'
import { isMissingTable, listAlerts } from '@/lib/notifications/member-notifications'

/** The bell polls about once a minute per open tab; this leaves room for a few tabs and "Load more". */
const LIMIT = { limit: 60, windowMs: 60_000 }

/**
 * GET /api/notifications/alerts?before=<cursor>&limit=30
 *
 * The signed-in member's OWN stored alerts, newest first. The person and the
 * workspace come from the session. `date_label` is the day in the business's
 * own time zone, for alerts older than a day.
 */
export async function GET(req: Request) {
  try {
    const ctx = await requireRole('viewer')
    const rl = checkRateLimit(`bell-alerts:${ctx.userId}`, LIMIT)
    if (!rl.success) return rateLimitResponse(rl)
    const url = new URL(req.url)
    const n = Number(url.searchParams.get('limit'))
    const before = url.searchParams.get('before')
    let page
    try {
      page = await listAlerts({ accountId: ctx.accountId, userId: ctx.userId, before, limit: Number.isFinite(n) && n > 0 ? n : undefined })
    } catch (err) {
      if (!isMissingTable(err)) throw err
      page = { items: [], next: null, unread: 0 } // migration 219 not applied on this server yet
    }
    const tz = await businessTimezone(ctx.accountId)
    const items = page.items.map((i) => ({ ...i, date_label: humanDate(new Date(i.created_at), tz) }))
    return NextResponse.json({ ...page, items }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    const res = toErrorResponse(err)
    if (res.status === 500) return NextResponse.json({ error: 'Could not load your alerts right now.' }, { status: 500 })
    return res
  }
}

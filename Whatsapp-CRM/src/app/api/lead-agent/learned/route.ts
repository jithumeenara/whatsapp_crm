import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { businessTimezone } from '@/lib/ai/human-date'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { buildLearnedReport, didLines, lastSevenDays, learnedLines } from '@/lib/lead-agent/weekly-learned'

/**
 * GET /api/lead-agent/learned — Lead AI step 7e, the "What I learned" tab:
 * today and the six days before it. Owners and admins only, because it names the team's
 * best closers. Read-only, this account only, counts and sentences written
 * by code; no customer names, numbers, messages or ids are returned.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin')
    // About six queries a time (one over a week of messages): Refresh is held to a few a minute per workspace.
    const rl = checkRateLimit(`lead-learned:${ctx.accountId}`, { limit: 6, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)
    const now = new Date()
    const tz = await businessTimezone(ctx.accountId)
    const range = lastSevenDays(now, tz)
    const r = await buildLearnedReport(ctx.accountId, range.from, range.to, tz, now)
    return NextResponse.json({
      days: r.days,
      did: didLines(r.did),
      learned: learnedLines(r.learned, true),
      closedLeads: r.learned.closedLeads,
      partial: r.partial,
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/learned] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load what the Lead AI learned. Please try again.' }, { status: 500 })
  }
}

import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { loadDecisionReport } from '@/lib/lead-agent/decisions/report'

/**
 * GET /api/lead-agent/decisions/report — Lead AI 1b extra: what the
 * "Decisions when stuck" questions of the last 30 days came to. Owners and
 * admins only (it names who answered). Read-only, this account only; counts
 * and staff names, never a customer's name, number, question or reply.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const rl = checkRateLimit(`lead-decision-report:${ctx.accountId}`, { limit: 10, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)
    const report = await loadDecisionReport(ctx.accountId, new Date())
    return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/decisions/report] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load the decisions report. Please try again.' }, { status: 500 })
  }
}

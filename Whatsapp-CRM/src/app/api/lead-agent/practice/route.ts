import { NextResponse } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadPracticeRows, readiness, summarise } from '@/lib/lead-agent/practice-report'

/**
 * GET /api/lead-agent/practice — the Practice report (Lead AI step 4b).
 * Supervisors and above who may open Leads (the excerpts are lead content).
 * Read-only, this account only: what the AI would have done in Suggest mode
 * in the last 30 days, against what the team did. Message samples are cut to
 * a few hundred characters; no ids, phone numbers or names are returned.
 */
export async function GET() {
  try {
    const ctx = await requireRole('supervisor')
    // Message excerpts are lead content: a supervisor whose Leads page was taken away does not see them.
    assertPageAccess(ctx, '/leads')
    const now = new Date()
    const report = summarise(await loadPracticeRows(ctx.accountId, now), now)
    // Step 4c: whether the practice is long and wide enough to suggest Assist.
    return NextResponse.json({ ...report, ready: readiness(report, now) }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/practice] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load the practice report. Please try again.' }, { status: 500 })
  }
}

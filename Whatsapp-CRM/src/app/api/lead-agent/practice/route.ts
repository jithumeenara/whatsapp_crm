import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadPracticeRows, summarise } from '@/lib/lead-agent/practice-report'

/**
 * GET /api/lead-agent/practice — the Practice report (Lead AI step 4b).
 * Supervisors and above, the same people who see the Lead AI settings card.
 * Read-only, this account only: what the AI would have done in Suggest mode
 * in the last 30 days, against what the team did. Message samples are cut to
 * a few hundred characters; no ids, phone numbers or names are returned.
 */
export async function GET() {
  try {
    const ctx = await requireRole('supervisor')
    const now = new Date()
    const report = summarise(await loadPracticeRows(ctx.accountId, now), now)
    return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/practice] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load the practice report. Please try again.' }, { status: 500 })
  }
}

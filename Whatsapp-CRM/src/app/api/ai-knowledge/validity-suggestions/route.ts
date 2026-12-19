import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { businessTimezone } from '@/lib/ai/human-date'
import { listPendingValidity } from '@/lib/ai/knowledge-insights/validity-review'

/**
 * GET /api/ai-knowledge/validity-suggestions
 *
 * End dates found inside this account's knowledge entries, waiting for an
 * owner or admin to accept or dismiss (at most 200). Read only; nothing is
 * applied until somebody accepts one. `timezone` is the business zone the
 * screen shows the dates in.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const [suggestions, timezone] = await Promise.all([listPendingValidity(ctx.accountId), businessTimezone(ctx.accountId)])
    return NextResponse.json({ suggestions, timezone })
  } catch (err) {
    return toErrorResponse(err)
  }
}

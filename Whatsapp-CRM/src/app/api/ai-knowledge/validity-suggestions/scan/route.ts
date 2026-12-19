import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { scanAccountValidity } from '@/lib/ai/knowledge-insights/validity-scan'

/**
 * POST /api/ai-knowledge/validity-suggestions/scan
 *
 * "Scan again": reads this account's entries that have no end date and notes
 * any end date written inside them for review. Safe to press twice (a date
 * already noted, accepted or dismissed is not added again). Rate-limited.
 */
export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const limited = checkRateLimit(`validity-scan:${ctx.accountId}`, RATE_LIMITS.aiBatch)
    if (!limited.success) return rateLimitResponse(limited)
    const result = await scanAccountValidity(ctx.accountId)
    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'knowledge_source', id: null, label: null },
      meta: { op: 'validity_scan', scanned: result.scanned, created: result.created },
    })
    return NextResponse.json({ scanned: result.scanned, created: result.created, unavailable: result.unavailable === true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { findSuggestions, listPendingSuggestions } from '@/lib/ai/knowledge-insights/suggestions'

/**
 * GET   the drafts waiting for a decision.
 * POST  "Find suggestions": look at finished staff chats and draft Q&A
 *       (one bounded model call). On demand only, rate-limited, and it
 *       stops when the month's AI budget is used up.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ctx = await requirePageAccess('/ai-quality', 'supervisor')
    return NextResponse.json({ suggestions: await listPendingSuggestions(ctx.accountId) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/ai-quality', 'supervisor')
    const limited = checkRateLimit(`ai-batch:${ctx.accountId}`, RATE_LIMITS.aiBatch)
    if (!limited.success) return rateLimitResponse(limited)
    const result = await findSuggestions(ctx.accountId, ctx.userId)
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'knowledge_suggestion', id: null, label: null },
      meta: { op: 'find_suggestions', created: result.created, searched: result.searched },
    })
    return NextResponse.json({ created: result.created, searched: result.searched })
  } catch (err) {
    return toErrorResponse(err)
  }
}

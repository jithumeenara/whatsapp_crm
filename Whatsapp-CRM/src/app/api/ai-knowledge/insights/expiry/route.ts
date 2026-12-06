import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { noticeExpiringKnowledge } from '@/lib/ai/knowledge-insights/expiry'

/**
 * POST /api/ai-knowledge/insights/expiry
 *
 * Sends this account's owners and admins the "expires within 7 days"
 * notice now (each entry and end date is announced once, so pressing it
 * twice sends nothing new). The daily run for every account is
 * runKnowledgeExpiryNotices(), registered in server.ts.
 */
export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const result = await noticeExpiringKnowledge(ctx.accountId)
    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'knowledge_source', id: null, label: null },
      meta: { op: 'expiry_notice', entries: result.entries.length },
    })
    return NextResponse.json(result)
  } catch (err) {
    return toErrorResponse(err)
  }
}

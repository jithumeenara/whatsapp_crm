import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { sendSampleAsk } from '@/lib/lead-agent/decisions/sample'

/**
 * POST /api/lead-agent/decisions/sample
 * Sends the workspace's owners and admins a TEST question on Telegram / WhatsApp so they can see what an ask looks like.
 * Its buttons only answer "Test — nothing changed": no lead, assignment or customer message is ever touched.
 * Admins and owners only; rate limited and audit logged.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRole('admin')
    const rl = checkRateLimit(`lead-decision-sample:${ctx.accountId}`, { limit: 5, windowMs: 10 * 60_000 })
    if (!rl.success) return rateLimitResponse(rl)
    const r = await sendSampleAsk(ctx.accountId)
    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'lead_agent_decision', id: r.decisionId },
      meta: { op: 'lead_agent_decision_sample', delivered: r.delivered },
    })
    return NextResponse.json({
      ok: true,
      delivered: r.delivered,
      message: r.delivered > 0
        ? `Sample question sent to ${r.delivered} message${r.delivered === 1 ? '' : 's'}. Press a button to try it: nothing will change.`
        : 'Nobody could be reached. Check that an owner or admin linked Telegram or WhatsApp in Admin Chat and has alerts switched on.',
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

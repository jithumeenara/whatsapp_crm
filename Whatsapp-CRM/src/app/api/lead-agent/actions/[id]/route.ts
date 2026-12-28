import { NextRequest, NextResponse } from 'next/server'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { getAgentSettings } from '@/lib/lead-agent/store'
import { applySuggestion, approveDraft, approvePayment, DecideError, rejectAction } from '@/lib/lead-agent/decide'

/**
 * PATCH /api/lead-agent/actions/[id]  { decision: 'approve' | 'reject' | 'apply', text? }
 *   Step 7d-2, a payment link: { decision: 'approve', kind: 'payment', amount? } (amount checked on the server)
 *
 * Agents act on leads that are theirs or in the pool; supervisors and above
 * on any. The record is loaded with the caller's account id, and a decision
 * is claimed with a conditional update, so it happens once.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('agent')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    if (!UUID.test(id)) return NextResponse.json({ error: 'That item was not found.' }, { status: 404 })

    const rl = checkRateLimit(`lead-agent-decide:${ctx.userId}`, { limit: 60, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const settings = await getAgentSettings(ctx.accountId)
    if (settings.mode === 'off') return NextResponse.json({ error: 'The Lead AI agent is switched off.' }, { status: 409 })

    const body = (await req.json().catch(() => null)) as { decision?: unknown; text?: unknown; kind?: unknown; amount?: unknown } | null
    const decision = body?.decision
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'apply') {
      return NextResponse.json({ error: 'Decision must be approve, reject or apply.' }, { status: 400 })
    }
    const who = { userId: ctx.userId, role: ctx.role }
    const text = typeof body?.text === 'string' ? body.text : null

    let result: Record<string, unknown> = { ok: true }
    if (decision === 'approve' && body?.kind === 'payment') {
      // Anything but a number (or nothing = the amount shown) is refused by approvePayment.
      const amount = body.amount === undefined || body.amount === null ? null : typeof body.amount === 'number' ? body.amount : Number.NaN
      const paid = await approvePayment(ctx.accountId, id, who, amount)
      await audit(auditCtx(req, ctx), {
        action: 'payment.link_created',
        target: { type: 'payment', id: paid.paymentId, label: paid.referenceId },
        meta: { gateway: paid.gateway, amount: paid.amount, currency: 'INR', lead_agent_action_id: id, edited_amount: paid.edited },
      })
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'lead_agent_action', id },
        meta: { op: 'lead_agent_approve_payment', edited: paid.edited },
      })
      return NextResponse.json({ ok: true, sent: true })
    }
    if (decision === 'approve') result = { ok: true, ...(await approveDraft(ctx.accountId, id, who, text)) }
    else if (decision === 'reject') await rejectAction(ctx.accountId, id, who)
    else result = { ok: true, ...(await applySuggestion(ctx.accountId, id, who)) }

    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'lead_agent_action', id },
      meta: { op: `lead_agent_${decision}`, edited: decision === 'approve' && text !== null },
    })
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof DecideError) return NextResponse.json({ error: err.message }, { status: err.status })
    return toErrorResponse(err)
  }
}

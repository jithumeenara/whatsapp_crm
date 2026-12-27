import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { clearOfferDrafts } from '@/lib/lead-agent/win-back'

/**
 * PATCH /api/lead-agent/offers/[id]  { action: 'end' }   (Lead AI step 7a)
 *
 * Admins and owners end an offer early. Its drafts that were not sent are
 * cleared; the offer stays in the list as ended. Loaded with the caller's
 * account id; ending twice is the same as once.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    if (!UUID.test(id)) return NextResponse.json({ error: 'That offer was not found.' }, { status: 404 })
    const rl = checkRateLimit(`lead-agent-offer:${ctx.userId}`, { limit: 10, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as { action?: unknown } | null
    if (body?.action !== 'end') return NextResponse.json({ error: 'The only change is to end the offer.' }, { status: 400 })

    const offer = await prisma.leadAgentOffer.findFirst({ where: { id, account_id: ctx.accountId }, select: { id: true } })
    if (!offer) return NextResponse.json({ error: 'That offer was not found.' }, { status: 404 })

    const ended = await prisma.leadAgentOffer.updateMany({
      where: { id, account_id: ctx.accountId, status: 'active' },
      data: { status: 'ended', ended_at: new Date(), ended_by: ctx.userId },
    })
    const cleared = await clearOfferDrafts(ctx.accountId, id)
    if (ended.count > 0) {
      await audit(auditCtx(req, ctx), {
        action: 'record.updated',
        target: { type: 'lead_agent_offer', id },
        meta: { op: 'lead_agent_offer_end', cleared },
      })
    }
    return NextResponse.json({ ok: true, cleared })
  } catch (err) {
    return toErrorResponse(err)
  }
}

import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { drawGiveaway } from '@/lib/meta/giveaway'
import { giveawayError, isGiveawayId, notFound } from '../../respond'

const DRAW_LIMIT = { limit: 10, windowMs: 60_000 }

/**
 * POST — draw the winners of a closed giveaway (admin+) and reveal the
 * seed. Once only: the status moves closed → drawn in the same statement
 * that claims the draw, so a second request gets 409.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const rl = checkRateLimit(`giveaway-draw:${ctx.accountId}`, DRAW_LIMIT)
    if (!rl.success) return rateLimitResponse(rl)
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const result = await drawGiveaway(ctx.accountId, id, ctx.userId)
    await audit(auditCtx(req, ctx), { action: 'record.status_changed', target: { type: 'giveaway', id, label: result.giveaway.title }, meta: { status: 'drawn', winners: result.winners.length } })
    return NextResponse.json(result)
  } catch (err) {
    return giveawayError(err, 'draw')
  }
}

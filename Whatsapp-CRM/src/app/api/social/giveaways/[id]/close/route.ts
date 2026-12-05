import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { closeGiveaway } from '@/lib/meta/giveaway'
import { giveawayError, isGiveawayId, notFound } from '../../respond'

/**
 * POST — close a draft (admin+): freeze who qualifies, make the secret
 * seed and publish its hash. Atomic: a second click gets 409.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const giveaway = await closeGiveaway(ctx.accountId, id, ctx.userId)
    await audit(auditCtx(req, ctx), { action: 'record.status_changed', target: { type: 'giveaway', id, label: giveaway.title }, meta: { status: 'closed', seed_hash: giveaway.seed_hash, entries: giveaway.entries_count } })
    return NextResponse.json({ giveaway })
  } catch (err) {
    return giveawayError(err, 'close')
  }
}

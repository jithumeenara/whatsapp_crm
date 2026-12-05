import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { businessTimezone } from '@/lib/ai/human-date'
import { cleanGiveawayInput, createGiveaway, listGiveaways } from '@/lib/meta/giveaway'
import { giveawayError } from './respond'

/**
 * Giveaways on the workspace's own posts (src/lib/meta/giveaway.ts).
 *   GET  — the list, plus the business time zone for showing times (viewer+)
 *   POST { channel, post_id, title, starts_at, ends_at, winners_count, rules } — a new draft (admin+)
 */
export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const [giveaways, timezone] = await Promise.all([listGiveaways(ctx.accountId), businessTimezone(ctx.accountId)])
    return NextResponse.json({ giveaways, timezone, can_manage: ctx.role === 'admin' || ctx.role === 'owner' })
  } catch (err) {
    return giveawayError(err, 'list')
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const input = cleanGiveawayInput(await req.json().catch(() => null))
    if (!input.ok) return NextResponse.json({ error: input.error }, { status: 400 })
    const giveaway = await createGiveaway(ctx.accountId, ctx.userId, input.value)
    await audit(auditCtx(req, ctx), { action: 'record.created', target: { type: 'giveaway', id: giveaway.id, label: giveaway.title }, meta: { winners_count: giveaway.winners_count } })
    return NextResponse.json({ giveaway })
  } catch (err) {
    return giveawayError(err, 'create')
  }
}

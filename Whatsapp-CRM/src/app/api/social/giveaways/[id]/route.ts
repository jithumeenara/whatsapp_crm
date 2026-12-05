import { NextResponse } from 'next/server'
import { requirePageAccess } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { auditTimeline, cleanGiveawayInput, deleteDraft, getGiveaway, giveawayView, listWinners, updateDraft } from '@/lib/meta/giveaway'
import { giveawayError, isGiveawayId, notFound } from '../respond'

type Params = { params: Promise<{ id: string }> }

/**
 *   GET    — one giveaway, its winners (display names only) and its audit timeline (viewer+)
 *   PATCH  — change a draft (admin+); a closed giveaway is frozen
 *   DELETE — delete a draft (admin+); a closed or drawn one is kept as proof
 */
export async function GET(_req: Request, { params }: Params) {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const g = await getGiveaway(prisma, ctx.accountId, id)
    if (!g) return notFound()
    const [winners, timeline] = await Promise.all([listWinners(ctx.accountId, id), auditTimeline(ctx.accountId, id)])
    return NextResponse.json({
      giveaway: giveawayView(g),
      winners: winners.map((w) => ({ rank: w.rank, display: w.display ?? 'Someone' })),
      timeline: timeline.map((t) => ({ at: t.at.toISOString(), action: t.action, who: t.actor_name, detail: timelineDetail(t.action, t.detail) })),
    })
  } catch (err) {
    return giveawayError(err, 'get')
  }
}

/** Only the hashes and counts a timeline shows — never ids from the entries. */
function timelineDetail(action: string, raw: unknown): Record<string, unknown> {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (action === 'closed') return { seed_hash: d.seed_hash, entries_hash: d.entries_hash, eligible: d.eligible, checked: d.checked }
  if (action === 'drawn') return { seed: d.seed, winners: Array.isArray(d.winners) ? d.winners.length : 0 }
  if (action === 'created' || action === 'updated') return { title: d.title, winners_count: d.winners_count }
  return {}
}

export async function PATCH(req: Request, { params }: Params) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const input = cleanGiveawayInput(await req.json().catch(() => null))
    if (!input.ok) return NextResponse.json({ error: input.error }, { status: 400 })
    const giveaway = await updateDraft(ctx.accountId, ctx.userId, id, input.value)
    await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'giveaway', id, label: giveaway.title } })
    return NextResponse.json({ giveaway })
  } catch (err) {
    return giveawayError(err, 'update')
  }
}

export async function DELETE(req: Request, { params }: Params) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const { id } = await params
    if (!isGiveawayId(id)) return notFound()
    const title = await deleteDraft(ctx.accountId, id)
    await audit(auditCtx(req, ctx), { action: 'record.deleted', target: { type: 'giveaway', id, label: title } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return giveawayError(err, 'delete')
  }
}

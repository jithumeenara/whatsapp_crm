import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { unlinkMember } from '@/lib/notifications/member-telegram'

/**
 * DELETE /api/account/members/[userId]/telegram-link
 *
 * An admin disconnects a member's Telegram alerts (a lost phone, a person who
 * left a shared account). The member is looked up inside the admin's own
 * business: an id from the address is never enough. Their alert choices stay;
 * they can connect again themselves.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function DELETE(req: Request, { params }: { params: Promise<{ userId: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { userId } = await params
    if (!UUID.test(userId)) return NextResponse.json({ error: 'That is not a member.' }, { status: 400 })
    const member = await prisma.profile.findFirst({ where: { account_id: ctx.accountId, user_id: userId }, select: { user_id: true } })
    if (!member) return NextResponse.json({ error: 'That member was not found in your business.' }, { status: 404 })
    const removed = await unlinkMember(ctx.accountId, userId)
    if (removed) await audit(auditCtx(req, ctx), { action: 'member.telegram_unlinked', target: { type: 'member', id: userId } })
    return NextResponse.json({ ok: true, removed })
  } catch (err) {
    return toErrorResponse(err)
  }
}

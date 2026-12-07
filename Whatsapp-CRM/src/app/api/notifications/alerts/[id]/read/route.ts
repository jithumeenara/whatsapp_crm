import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { markAlertRead } from '@/lib/notifications/member-notifications'

/**
 * POST /api/notifications/alerts/[id]/read
 *
 * Marks one of the signed-in member's OWN alerts as read. The alert is looked
 * up with user_id AND account_id from the session: an id from the address is
 * never enough, and somebody else's alert answers 404.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('viewer')
    const { id } = await params
    const found = await markAlertRead(ctx.accountId, ctx.userId, id)
    if (!found) return NextResponse.json({ error: 'That alert was not found.' }, { status: 404 })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

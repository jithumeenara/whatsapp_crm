import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { markAllAlertsRead } from '@/lib/notifications/member-notifications'

/** POST /api/notifications/alerts/read-all — marks all of the signed-in member's own alerts as read. */
export async function POST() {
  try {
    const ctx = await requireRole('viewer')
    const marked = await markAllAlertsRead(ctx.accountId, ctx.userId)
    return NextResponse.json({ ok: true, marked })
  } catch (err) {
    return toErrorResponse(err)
  }
}

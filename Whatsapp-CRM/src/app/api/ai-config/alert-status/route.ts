import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { alertStatus } from '@/lib/ai/alert-status'

/**
 * Settings → AI → Hand off when unsure: whether the WhatsApp handover
 * alert can be sent at all, and what happened to the last alert. Reads
 * only. Admin only, like the rest of AI Config.
 */

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await alertStatus(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit } from '@/lib/rate-limit'
import { businessTimezone } from '@/lib/ai/human-date'
import { loadConversionStatus } from '@/lib/meta-ads/conversion-status'

/**
 * GET /api/meta-ads/conversions/status — per channel, how many results
 * reached Meta in the last 30 days and why the others did not. Admin and
 * owner; this workspace only; counts and reasons only.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const limited = checkRateLimit(`conversions-status:${ctx.accountId}`, { limit: 30, windowMs: 60_000 })
    if (!limited.success) return NextResponse.json({ error: 'Too many refreshes. Try again in a minute.' }, { status: 429 })
    const zone = await businessTimezone(ctx.accountId)
    return NextResponse.json(await loadConversionStatus(ctx.accountId, zone))
  } catch (err) {
    return toErrorResponse(err)
  }
}

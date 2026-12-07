import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { notifyMember } from '@/lib/notifications/notify-member'
import { myTelegramState } from '@/lib/notifications/member-telegram'

/**
 * POST /api/me/telegram-link/test
 *
 * Sends the signed-in member a test alert (their own, to their own Telegram
 * and their own bell). "Sent" is only said when Telegram accepted it.
 */
const LIMIT = { limit: 3, windowMs: 10 * 60_000 }

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('viewer')
    const rl = checkRateLimit(`member-tg-test:${ctx.userId}`, LIMIT)
    if (!rl.success) return rateLimitResponse(rl)

    const before = await myTelegramState(ctx.accountId, ctx.userId)
    if (before.status !== 'linked') return NextResponse.json({ error: 'Connect Telegram first, then send a test.' }, { status: 409 })

    const result = await notifyMember({
      accountId: ctx.accountId,
      userId: ctx.userId,
      kind: 'system',
      title: 'Test alert — your alerts are working',
      body: 'This is a test from the CRM. Nothing for you to do.',
      link: '/settings?tab=members',
      urgent: true,
    })
    await audit(auditCtx(req, ctx), { action: 'member.alert_tested', target: { type: 'member', id: ctx.userId }, meta: { telegram: result.telegram } })
    if (result.telegram !== 'sent') {
      const after = await myTelegramState(ctx.accountId, ctx.userId)
      return NextResponse.json({ error: after.last_error ?? 'Telegram did not accept the test alert. Try Reconnect.', telegram: result.telegram }, { status: 502 })
    }
    return NextResponse.json({ ok: true, telegram: 'sent' })
  } catch (err) {
    return toErrorResponse(err)
  }
}

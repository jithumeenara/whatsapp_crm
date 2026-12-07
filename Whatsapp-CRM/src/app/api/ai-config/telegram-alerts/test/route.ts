import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { sendTelegramStaffAlert } from '@/lib/ai/staff-telegram'
import { listAlertNumbers } from '@/lib/ai/telegram-alert-numbers'
import { telegramTestMessage } from '@/lib/ai/telegram-test-outcome'

/**
 * POST /api/ai-config/telegram-alerts/test — "Send test alert".
 *
 * Sends a clearly marked sample handover alert through the very same path
 * a real one takes (the numbers set in Settings → AI if any is linked,
 * otherwise the Admin Chat recipients), so a green result means real
 * alerts will arrive. No customer data: a made-up name and number.
 * Admin only, rate limited, audited.
 */
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = checkRateLimit(`tg-alert-test:${ctx.userId}`, { limit: 5, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)

    const sent = await sendTelegramStaffAlert(ctx.accountId, {
      who: 'Test customer',
      phone: '910000000000',
      quote: 'This is a test alert from your CRM.',
      reason: 'TEST — checking that handover alerts reach you',
    })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_telegram_alert_test',
      fields: [],
      meta: { sent },
    })
    // On a miss, say why: which number is still waiting to link, or that
    // no bot is connected — "nobody is reachable" alone left owners stuck.
    let message = telegramTestMessage({ sent, numbers: [], botConnected: true })
    if (sent === 0) {
      const { botForAccount } = await import('@/lib/telegram/store')
      // A failed lookup must not turn into wrong advice ("connect a bot").
      const [numbers, bot] = await Promise.all([listAlertNumbers(ctx.accountId), botForAccount(ctx.accountId)])
        .catch((err: unknown) => {
          console.error('[telegram-alerts/test] could not check why:', err instanceof Error ? err.message : err)
          return [null, null] as const
        })
      message = numbers
        ? telegramTestMessage({ sent, numbers, botConnected: !!bot })
        : 'Not sent, and the reason could not be checked. Try again in a minute.'
    }
    return NextResponse.json({ sent, message })
  } catch (err) {
    return toErrorResponse(err)
  }
}

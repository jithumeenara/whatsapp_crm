import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { addAlertNumber, cleanAlertPhone, listAlertNumbers, removeAlertNumber } from '@/lib/ai/telegram-alert-numbers'

/**
 * GET / POST / DELETE /api/ai-config/telegram-alerts/numbers
 *
 * The Telegram numbers that get AI handover alerts (Settings → AI). Once any
 * is verified, Telegram alerts go ONLY to verified numbers. Adding one
 * returns a one-time start link to this workspace's own bot; the person
 * opens it and shares their own contact, which must match the number
 * (src/lib/ai/telegram-alert-numbers.ts). Admin only, audited.
 */

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const { botForAccount } = await import('@/lib/telegram/store')
    const [numbers, bot] = await Promise.all([listAlertNumbers(ctx.accountId), botForAccount(ctx.accountId).catch(() => null)])
    return NextResponse.json({ numbers, bot_connected: !!bot }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = checkRateLimit(`tg-alert-numbers:${ctx.userId}`, { limit: 20, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)
    const body = (await req.json().catch(() => null)) as { name?: unknown; phone?: unknown } | null
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    if (name.length < 1 || name.length > 80) return NextResponse.json({ error: 'Enter a name (up to 80 characters).' }, { status: 400 })
    const phone = cleanAlertPhone(body?.phone)
    if (!phone) return NextResponse.json({ error: 'Enter the Telegram phone number with country code, e.g. +91 98765 43210.' }, { status: 400 })

    const { botForAccount } = await import('@/lib/telegram/store')
    const bot = await botForAccount(ctx.accountId).catch(() => null)
    if (!bot) return NextResponse.json({ error: 'Connect a Telegram bot first (Settings → Channels → Telegram).' }, { status: 400 })

    const added = await addAlertNumber({ accountId: ctx.accountId, userId: ctx.userId, name, phone })
    if (!added.ok) return NextResponse.json({ error: added.error }, { status: 400 })
    if (added.alreadyLinked) return NextResponse.json({ already_linked: true })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_telegram_alert_numbers',
      fields: ['telegram_alert_numbers'],
      meta: { verb: 'added', number_id: added.id },
    })
    return NextResponse.json({
      id: added.id,
      link: `https://t.me/${bot.username}?start=${added.payload}`,
      expires_at: added.expiresAt.toISOString(),
    })
  } catch (err) {
    console.error('[telegram-alert-numbers] add failed:', err instanceof Error ? err.message : err)
    return toErrorResponse(err)
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const id = new URL(req.url).searchParams.get('id') ?? ''
    if (!UUID.test(id)) return NextResponse.json({ error: 'Choose a number to remove.' }, { status: 400 })
    const removed = await removeAlertNumber(ctx.accountId, id)
    if (!removed) return NextResponse.json({ error: 'That number is not on this workspace.' }, { status: 404 })
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_telegram_alert_numbers',
      fields: ['telegram_alert_numbers'],
      meta: { verb: 'removed', number_id: id },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

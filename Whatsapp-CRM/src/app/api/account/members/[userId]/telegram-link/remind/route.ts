import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { dayKey } from '@/lib/audit/zoned'
import { businessTimezone } from '@/lib/ai/human-date'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { notifyMember } from '@/lib/notifications/notify-member'
import { botUsername, myTelegramState } from '@/lib/notifications/member-telegram'

/**
 * POST /api/account/members/[userId]/telegram-link/remind
 *
 * An admin nudges a member to connect Telegram: the member gets an alert in
 * their bell ("Link your Telegram to get lead alerts"). Once a day per member
 * (the business's own day), so a second press the same day does nothing.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIMIT = { limit: 20, windowMs: 10 * 60_000 }

export async function POST(req: Request, { params }: { params: Promise<{ userId: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const rl = checkRateLimit(`member-tg-remind:${ctx.userId}`, LIMIT)
    if (!rl.success) return rateLimitResponse(rl)
    const { userId } = await params
    if (!UUID.test(userId)) return NextResponse.json({ error: 'That is not a member.' }, { status: 400 })
    const member = await prisma.profile.findFirst({ where: { account_id: ctx.accountId, user_id: userId }, select: { user_id: true } })
    if (!member) return NextResponse.json({ error: 'That member was not found in your business.' }, { status: 404 })

    if ((await botUsername(ctx.accountId)) === null) {
      return NextResponse.json({ error: 'No Telegram bot is connected yet. Connect one in Settings → Channels → Telegram first.' }, { status: 409 })
    }
    const state = await myTelegramState(ctx.accountId, userId)
    // A healthy link needs no reminder. A broken one (the member blocked the bot) does: it asks them to reconnect.
    const broken = state.status === 'linked' && Boolean(state.last_error)
    if (state.status === 'linked' && !broken) return NextResponse.json({ error: 'This member already has Telegram connected.' }, { status: 409 })

    const day = dayKey(new Date(), await businessTimezone(ctx.accountId))
    const dedupeKey = `link_reminder:${day}`
    const already = await prisma.memberNotification.findFirst({ where: { account_id: ctx.accountId, user_id: userId, dedupe_key: dedupeKey }, select: { id: true } }).catch(() => null)
    if (already) return NextResponse.json({ ok: true, reminded: false, reason: 'duplicate' })

    const result = await notifyMember({
      accountId: ctx.accountId,
      userId,
      kind: 'system',
      title: broken ? 'Reconnect your Telegram to get lead alerts' : 'Link your Telegram to get lead alerts',
      body: broken ? 'Your Telegram stopped receiving alerts. Open Settings → Members and press Reconnect.' : 'Open Settings → Members and press Connect Telegram. It takes about a minute.',
      link: '/settings?tab=members',
      dedupeKey,
    })
    await audit(auditCtx(req, ctx), { action: 'member.alert_reminded', target: { type: 'member', id: userId }, meta: { sent: result.stored } })
    // Nothing stored and not a duplicate (checked above): the member was inactive or the database failed.
    // notifyMember says "skipped" only when it stored nothing.
    const reason = !result.stored && result.telegram === 'skipped' ? 'failed' : undefined
    return NextResponse.json({ ok: true, reminded: result.stored, ...(reason ? { reason } : {}) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

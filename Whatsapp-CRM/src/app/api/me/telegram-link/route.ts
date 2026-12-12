import { NextResponse } from 'next/server'
import QRCode from 'qrcode'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { parseWorkingHours } from '@/lib/agents/working-hours'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { ALERT_KINDS, KIND_INFO, isAlertKind, type AlertKind } from '@/lib/notifications/member-alerts'
import { botUsername, myTelegramState, saveMemberPrefs, startMemberLink, unlinkMember } from '@/lib/notifications/member-telegram'

/**
 * A member's OWN Telegram link for their lead alerts. Self only: the person
 * and the workspace come from the session, never from the request, so nobody
 * can read, start, change or remove somebody else's link here. (An admin
 * removes another member's link in /api/account/members/[userId]/telegram-link.)
 *
 *   GET     state: linked / waiting / expired / not_linked, alert choices
 *   POST    start linking: a one-time link and QR for the account's bot
 *   PATCH   save alert choices ({ kinds, quiet_outside_hours })
 *   DELETE  disconnect
 */

const START_LIMIT = { limit: 6, windowMs: 10 * 60_000 }
const PREFS_LIMIT = { limit: 30, windowMs: 60_000 }

const NO_BOT_MESSAGE = "Your business hasn't connected a Telegram bot yet — ask the owner: Settings → Channels → Telegram."

export async function GET() {
  try {
    const ctx = await requireRole('viewer')
    const [state, bot, profile] = await Promise.all([
      myTelegramState(ctx.accountId, ctx.userId),
      botUsername(ctx.accountId),
      prisma.profile.findFirst({ where: { account_id: ctx.accountId, user_id: ctx.userId }, select: { working_hours: true } }).catch(() => null),
    ])
    // Quiet hours only do something for a member who has working hours.
    return NextResponse.json({ ...state, bot_connected: bot !== null, has_working_hours: parseWorkingHours(profile?.working_hours) !== null }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('viewer')
    const rl = checkRateLimit(`member-tg-start:${ctx.userId}`, START_LIMIT)
    if (!rl.success) return rateLimitResponse(rl)

    const bot = await botUsername(ctx.accountId)
    if (!bot) return NextResponse.json({ error: NO_BOT_MESSAGE }, { status: 409 })

    const started = await startMemberLink({ accountId: ctx.accountId, userId: ctx.userId })
    if (!started.ok) {
      return NextResponse.json({ error: 'Telegram is already connected. Disconnect it first to connect a different one.' }, { status: 409 })
    }
    const link = `https://t.me/${bot}?start=${started.payload}`
    let qr: string | null = null
    try {
      qr = await QRCode.toDataURL(link, { margin: 1, width: 240, errorCorrectionLevel: 'M' })
    } catch (err) {
      console.error('[me/telegram-link] QR failed:', err instanceof Error ? err.message : err)
    }
    await audit(auditCtx(req, ctx), { action: 'member.telegram_link_started', target: { type: 'member', id: ctx.userId } })
    // The code is in this answer only; the database keeps a hash.
    return NextResponse.json({ link, qr, expires_at: started.expiresAt.toISOString() }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PATCH(req: Request) {
  try {
    const ctx = await requireRole('viewer')
    const rl = checkRateLimit(`member-tg-prefs:${ctx.userId}`, PREFS_LIMIT)
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'Send the choices to save.' }, { status: 400 })
    const unknown = Object.keys(body).filter((k) => k !== 'kinds' && k !== 'quiet_outside_hours')
    if (unknown.length > 0) return NextResponse.json({ error: 'Only alert kinds and quiet hours can be changed here.' }, { status: 400 })

    const prefs: { kinds?: Partial<Record<AlertKind, boolean>>; quiet_outside_hours?: boolean } = {}
    if ('kinds' in body) {
      const k = body.kinds
      if (!k || typeof k !== 'object' || Array.isArray(k)) return NextResponse.json({ error: 'The alert kinds must be a list of on/off choices.' }, { status: 400 })
      const kinds: Partial<Record<AlertKind, boolean>> = {}
      for (const [key, value] of Object.entries(k as Record<string, unknown>)) {
        if (!isAlertKind(key)) return NextResponse.json({ error: 'One of those alert kinds is not known.' }, { status: 400 })
        if (typeof value !== 'boolean') return NextResponse.json({ error: 'Each alert kind must be on or off.' }, { status: 400 })
        if (!KIND_INFO[key].mutable && value === false) return NextResponse.json({ error: 'Messages from the CRM cannot be switched off.' }, { status: 400 })
        kinds[key] = value
      }
      prefs.kinds = kinds
    }
    if ('quiet_outside_hours' in body) {
      if (typeof body.quiet_outside_hours !== 'boolean') return NextResponse.json({ error: 'Quiet hours must be on or off.' }, { status: 400 })
      prefs.quiet_outside_hours = body.quiet_outside_hours
    }
    if (prefs.kinds === undefined && prefs.quiet_outside_hours === undefined) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })

    await saveMemberPrefs(ctx.accountId, ctx.userId, prefs)
    await audit(auditCtx(req, ctx), {
      action: 'member.alerts_changed',
      target: { type: 'member', id: ctx.userId },
      meta: { fields: [...(prefs.kinds ? Object.keys(prefs.kinds).filter((k) => (ALERT_KINDS as readonly string[]).includes(k)) : []), ...(prefs.quiet_outside_hours !== undefined ? ['quiet_outside_hours'] : [])].sort() },
    })
    const state = await myTelegramState(ctx.accountId, ctx.userId)
    return NextResponse.json({ ...state }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await requireRole('viewer')
    const removed = await unlinkMember(ctx.accountId, ctx.userId)
    if (removed) await audit(auditCtx(req, ctx), { action: 'member.telegram_unlinked', target: { type: 'member', id: ctx.userId } })
    return NextResponse.json({ ok: true, removed })
  } catch (err) {
    return toErrorResponse(err)
  }
}

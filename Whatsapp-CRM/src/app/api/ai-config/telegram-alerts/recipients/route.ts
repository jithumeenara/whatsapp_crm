import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { setTelegramAlertMembers, telegramAlertMembers } from '@/lib/ai/telegram-alert-setting'
import { telegramAlertCandidates } from '@/lib/ai/staff-telegram'

/**
 * Who gets the AI handover alert on Telegram (Settings → AI → Hand off
 * when unsure). The choice is made from team members who linked Telegram
 * through Admin Chat — a link proven by its verification code. A raw
 * Telegram chat id is never accepted. None chosen = the default: every
 * admin with Alerts ticked in Admin Chat.
 *
 * Returns names only (never Telegram ids). Admin only, like AI Config.
 */

export const dynamic = 'force-dynamic'

const MAX_MEMBERS = 50
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function view(accountId: string) {
  const [candidates, chosen] = await Promise.all([telegramAlertCandidates(accountId), telegramAlertMembers(accountId)])
  const picked = new Set(chosen)
  return {
    members: candidates.map((c) => ({ id: c.id, name: c.name, in_hours_now: c.in_hours_now, chosen: picked.has(c.id) })),
    uses_default: !candidates.some((c) => picked.has(c.id)),
  }
}

export async function GET() {
  try {
    const ctx = await requireRole('admin')
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await req.json().catch(() => null)) as { members?: unknown } | null
    const raw = body?.members
    if (!Array.isArray(raw) || raw.length > MAX_MEMBERS || !raw.every((v) => typeof v === 'string' && UUID.test(v))) {
      return NextResponse.json({ error: 'Send members as a list of team members.' }, { status: 400 })
    }
    const ids = [...new Set(raw as string[])]
    // Only people linked and verified on Telegram, still admins here.
    const allowed = new Set((await telegramAlertCandidates(ctx.accountId)).map((c) => c.id))
    if (ids.some((id) => !allowed.has(id))) {
      return NextResponse.json(
        { error: 'Someone you picked has not linked Telegram in Admin Chat. Refresh and try again.' },
        { status: 400 },
      )
    }
    const updated = await setTelegramAlertMembers(ctx.accountId, ids)
    if (updated === 0) {
      return NextResponse.json({ error: 'Save the AI settings once first, then choose who gets alerts.' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', {
      area: 'ai_telegram_alert_recipients',
      fields: ['handoff_alert_telegram_members'],
      meta: { count: ids.length },
    })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

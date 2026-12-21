import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { loadCompanyProfile } from '@/lib/ai/company-profile'
import { festivalSettingsFor, setFestivalSettings } from '@/lib/ai/reply-style-store'
import { checkFestivalBody, daysFor, regionsFor } from '@/lib/ai/greeting-days'
import { todayIn } from '@/lib/data-store/schedule-dates'

/**
 * GET / PUT /api/ai-config/festival
 *
 * Festival and national-day greetings (human-like AI plan 2b;
 * lib/ai/greeting-days.ts). Admin only, like the rest of AI Config.
 *
 * PUT { on: boolean, days: [{ key, on, date }], custom: [{ name, date, on }] }
 * — every field checked here; unknown keys and bad dates are refused.
 */

export const dynamic = 'force-dynamic'

async function view(accountId: string) {
  const [settings, profile, ai] = await Promise.all([
    festivalSettingsFor(accountId),
    loadCompanyProfile(accountId).catch(() => null),
    prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } }),
  ])
  const zone = profile?.timezone?.trim() || 'Asia/Kolkata'
  const { regions, label } = regionsFor(profile)
  return {
    on: settings.on,
    ready: Boolean(ai),
    region: label,
    hasState: Boolean(profile?.state?.trim()),
    today: todayIn(zone),
    days: daysFor(settings, regions, todayIn(zone)),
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
    const body = await req.json().catch(() => null)
    const checked = checkFestivalBody(body, await festivalSettingsFor(ctx.accountId))
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 })
    const exists = await prisma.aiConfig.findUnique({ where: { account_id: ctx.accountId }, select: { id: true } })
    if (!exists) return NextResponse.json({ error: 'Set up the AI assistant first.' }, { status: 400 })
    if (!(await setFestivalSettings(ctx.accountId, checked.value))) {
      return NextResponse.json({ error: 'This server needs an update before greetings can be saved (migration 230).' }, { status: 409 })
    }
    await auditConfigChange(auditCtx(req, ctx), 'config.ai_changed', { area: 'ai_festival', fields: ['on', 'days', 'custom'], meta: { on: checked.value.on } })
    return NextResponse.json(await view(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

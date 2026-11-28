import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { numberSettings, PERSONA_MAX, saveNumberSettings, type NumberSettings } from '@/lib/whatsapp/number-settings'
import { cleanPlain, isUuid } from '@/lib/meta/comment-triage'

/**
 * Per-number settings (lib/whatsapp/number-settings.ts, migration 185):
 *   GET  — this number's team, assignment mode and AI persona
 *   PUT  { assign_mode, team_user_ids, ai_persona } — only the fields sent
 * Owner only, like the rest of Settings → Channels; the number must belong
 * to this workspace, and every team member must be in it.
 */
export const dynamic = 'force-dynamic'
const MAX_TEAM = 50

async function ownNumber(accountId: string, id: string) {
  if (!isUuid(id)) return null
  return prisma.whatsAppConfig.findFirst({ where: { id, account_id: accountId }, select: { id: true } })
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('owner')
    const { id } = await params
    if (!(await ownNumber(ctx.accountId, id))) return NextResponse.json({ error: 'Number not found' }, { status: 404 })
    return NextResponse.json(await numberSettings(ctx.accountId, id))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('owner')
    const { id } = await params
    if (!(await ownNumber(ctx.accountId, id))) return NextResponse.json({ error: 'Number not found' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { assign_mode?: unknown; team_user_ids?: unknown; ai_persona?: unknown } | null
    if (!body) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })
    const next: NumberSettings = { ...(await numberSettings(ctx.accountId, id)) }

    if ('assign_mode' in body) {
      if (body.assign_mode !== 'none' && body.assign_mode !== 'round_robin') return NextResponse.json({ error: "assign_mode must be 'none' or 'round_robin'." }, { status: 400 })
      next.assign_mode = body.assign_mode
    }
    if ('team_user_ids' in body) {
      if (!Array.isArray(body.team_user_ids) || body.team_user_ids.length > MAX_TEAM || !body.team_user_ids.every(isUuid)) {
        return NextResponse.json({ error: `Choose up to ${MAX_TEAM} teammates.` }, { status: 400 })
      }
      const ids = [...new Set(body.team_user_ids as string[])]
      const members = await prisma.profile.findMany({ where: { account_id: ctx.accountId, user_id: { in: ids } }, select: { user_id: true } })
      if (members.length !== ids.length) return NextResponse.json({ error: 'Someone in the team is not in this workspace.' }, { status: 400 })
      next.team_user_ids = ids
    }
    if ('ai_persona' in body) {
      if (body.ai_persona !== null && typeof body.ai_persona !== 'string') return NextResponse.json({ error: 'The persona must be text.' }, { status: 400 })
      next.ai_persona = body.ai_persona === null ? null : cleanPlain(body.ai_persona, PERSONA_MAX)
    }
    if (next.assign_mode === 'round_robin' && next.team_user_ids.length === 0) {
      return NextResponse.json({ error: 'Add at least one teammate for turn-by-turn assignment.' }, { status: 400 })
    }
    await saveNumberSettings(ctx.accountId, id, next)
    await auditConfigChange(auditCtx(req, ctx), 'config.whatsapp_changed', {
      area: 'whatsapp_number_settings', fields: Object.keys(body), target: { type: 'whatsapp_config', id },
      meta: { assign_mode: next.assign_mode, team_size: next.team_user_ids.length, persona: Boolean(next.ai_persona) },
    })
    return NextResponse.json(next)
  } catch (err) {
    return toErrorResponse(err)
  }
}

import { NextRequest, NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { isAutoGroup, listRules, stopRule } from '@/lib/lead-agent/decisions/learn'

/**
 * Lead AI 1b extra: the kinds of question the agent decides itself after it was allowed to (learn.ts).
 *
 * GET  — which kinds it decides itself, was asked about, or was told no; names who allowed it, so owners and admins only.
 * POST { group, action: 'stop' } — stops it deciding that kind alone. Nothing it already decided is changed.
 * This account only; the group is checked against the fixed list.
 */
export async function GET() {
  try {
    const ctx = await requireRole('admin')
    const rules = await listRules(ctx.accountId)
    return NextResponse.json({ rules }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/decisions/auto-rules] failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not load what the Lead AI decides itself. Please try again.' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireRole('admin')
    const rl = checkRateLimit(`lead-auto-rules:${ctx.accountId}`, { limit: 20, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the choice as JSON.' }, { status: 400 })
    if (!isAutoGroup(body.group)) return NextResponse.json({ error: 'Choose one of the listed kinds of question.' }, { status: 400 })
    if (body.action !== 'stop') return NextResponse.json({ error: 'Only Stop can be chosen here.' }, { status: 400 })

    const stopped = await stopRule(ctx.accountId, body.group, ctx.userId, 'Stopped in Settings', new Date())
    if (stopped) {
      await audit(auditCtx(req, ctx), {
        action: 'config.lead_settings_changed',
        target: { type: 'lead_agent_auto_rule', id: body.group },
        meta: { op: 'lead_agent_auto_rule_stopped', group: body.group },
      })
    }
    return NextResponse.json({ ok: true, stopped, rules: await listRules(ctx.accountId) })
  } catch (err) {
    if (err instanceof Error && 'status' in err) return toErrorResponse(err)
    console.error('[lead-agent/decisions/auto-rules] stop failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not stop it. Nothing was changed; try again.' }, { status: 500 })
  }
}

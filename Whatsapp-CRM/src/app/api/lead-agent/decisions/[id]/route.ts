import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { assertPageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { parseOption, parsePendingVersion, statusOfFailure } from '@/lib/lead-agent/decisions/api'
import { core } from '@/lib/lead-agent/decisions/core'
import { isUuid } from '@/lib/lead-agent/decisions/store'

/**
 * POST /api/lead-agent/decisions/[id]  { option } or { text }
 *
 * The in-app way to answer the same question Telegram and WhatsApp ask. The
 * person is checked by the core (owner/admin of this workspace, or a
 * supervisor once the ask was escalated), the record is loaded with the
 * caller's account id, and the answer is claimed atomically: exactly one
 * answer wins and the others are told who did.
 *   { option }  a button: make_lead, not_lead, pool, agent:<user id>, snooze_30, send_reply, …
 *   { text }    the typed answer to "the AI cannot answer this"; it is shown back with Send / Edit first.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('supervisor')
    assertPageAccess(ctx, '/leads')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'That question was not found.' }, { status: 404 })
    const rl = checkRateLimit(`lead-decision:${ctx.userId}`, { limit: 60, windowMs: 60_000 })
    if (!rl.success) return rateLimitResponse(rl)

    const body = (await req.json().catch(() => null)) as { option?: unknown; text?: unknown; pending_v?: unknown } | null
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the answer as JSON.' }, { status: 400 })
    const profile = await prisma.profile.findFirst({ where: { user_id: ctx.userId, account_id: ctx.accountId }, select: { full_name: true } })
    const actor = { userId: ctx.userId, firstName: (profile?.full_name ?? '').trim().split(/\s+/)[0] || 'Someone', via: 'app' as const }

    let result
    let op: string
    if (body.text !== undefined) {
      if (typeof body.text !== 'string') return NextResponse.json({ error: 'The answer must be text.' }, { status: 400 })
      result = await core.answerWithText({ accountId: ctx.accountId, decisionId: id, text: body.text, actor })
      op = 'typed_answer'
    } else {
      const option = parseOption(body.option)
      if (!option) return NextResponse.json({ error: 'Choose one of the buttons.' }, { status: 400 })
      result = await core.answer({ accountId: ctx.accountId, decisionId: id, option, actor, pendingVersion: parsePendingVersion(body.pending_v) })
      op = option.startsWith('agent:') ? 'agent' : option
    }
    if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: statusOfFailure(result.code) })

    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'lead_agent_decision', id },
      meta: { op: 'lead_agent_decision_answered', choice: op },
    })
    return NextResponse.json({ ok: true, message: result.message, next: result.next ?? null })
  } catch (err) {
    return toErrorResponse(err)
  }
}

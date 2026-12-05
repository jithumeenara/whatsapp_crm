import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { businessTimezone } from '@/lib/ai/human-date'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { emitToAccount } from '@/lib/socket'
import {
  cancelQueued, isUuid, listQueue, META_HOURLY_LIMIT, MIN_HOURLY_CAP, privateReplyBudget, queueSettings,
  saveQueueSettings, sendQueuedNow, spikeState, SPIKE_TEXT_MAX,
} from '@/lib/meta/private-reply-queue'

/**
 * The viral-reel guard's queue (migration 204): automatic private replies
 * waiting for this hour's budget (Meta: 750 per hour per account / Page).
 *
 *   GET  — viewer+: waiting (best first) and recent, budget per channel, settings.
 *   POST — supervisor+: { action: 'cancel' | 'send_now', id }. Send now still
 *          counts against the hour's budget.
 *   PUT  — admin+: { hourly_cap?: 50–750, spike_public_reply?: text ≤ 300 | null }.
 *
 * Every row is loaded and changed with the caller's own workspace id.
 */
export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const [list, budget, settings, spike, timezone] = await Promise.all([
      listQueue(ctx.accountId),
      privateReplyBudget(ctx.accountId),
      queueSettings(ctx.accountId),
      spikeState(ctx.accountId),
      businessTimezone(ctx.accountId),
    ])
    return NextResponse.json({
      ready: list.ready,
      queued: list.queued,
      recent: list.recent,
      budget,
      spike: spike.spike,
      settings,
      timezone,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'supervisor')
    const limit = checkRateLimit(`comment-queue:${ctx.userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)
    const body = (await req.json().catch(() => null)) as { action?: unknown; id?: unknown } | null
    const action = body?.action
    const id = body?.id
    if (action !== 'cancel' && action !== 'send_now') return NextResponse.json({ error: 'Choose cancel or send now.' }, { status: 400 })
    if (!isUuid(id)) return NextResponse.json({ error: 'That queued reply was not found.' }, { status: 404 })

    if (action === 'cancel') {
      const ok = await cancelQueued(ctx.accountId, id)
      if (!ok) return NextResponse.json({ error: 'This reply is no longer waiting (sent, cancelled, or being sent right now).' }, { status: 409 })
      await audit(auditCtx(req, ctx), { action: 'message.deleted', target: { type: 'private_reply_queue', id, label: null }, meta: { kind: 'queued_private_reply_cancelled' } })
      return NextResponse.json({ ok: true })
    }

    const r = await sendQueuedNow(ctx.accountId, id)
    if (!r.ok) {
      const status = r.reason === 'not_found' ? 409 : r.reason === 'no_budget' ? 429 : 502
      return NextResponse.json({ error: r.error }, { status })
    }
    await audit(auditCtx(req, ctx), { action: 'message.sent', target: { type: 'private_reply_queue', id, label: null }, meta: { kind: 'queued_private_reply_sent_now' } })
    emitToAccount(ctx.accountId, 'social_comment', { queue: id })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'admin')
    const body = (await req.json().catch(() => null)) as { hourly_cap?: unknown; spike_public_reply?: unknown } | null
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })
    const cur = await queueSettings(ctx.accountId)
    const next = { ...cur }
    const fields: string[] = []
    if ('hourly_cap' in body) {
      const n = Number(body.hourly_cap)
      if (typeof body.hourly_cap !== 'number' && typeof body.hourly_cap !== 'string') return NextResponse.json({ error: 'The hourly limit must be a number.' }, { status: 400 })
      if (!Number.isInteger(n) || n < MIN_HOURLY_CAP || n > META_HOURLY_LIMIT) {
        return NextResponse.json({ error: `The hourly limit must be a whole number from ${MIN_HOURLY_CAP} to ${META_HOURLY_LIMIT}.` }, { status: 400 })
      }
      next.hourly_cap = n
      fields.push('hourly_cap')
    }
    if ('spike_public_reply' in body) {
      const v = body.spike_public_reply
      if (v === null) next.spike_public_reply = null
      else if (typeof v === 'string') {
        // Hidden / control characters never reach a public reply.
        const t = v.replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '').trim()
        if (t.length > SPIKE_TEXT_MAX) return NextResponse.json({ error: `The "check your DM" reply can be at most ${SPIKE_TEXT_MAX} characters.` }, { status: 400 })
        next.spike_public_reply = t || null
      } else return NextResponse.json({ error: 'The "check your DM" reply must be text.' }, { status: 400 })
      fields.push('spike_public_reply')
    }
    if (fields.length === 0) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })
    const saved = await saveQueueSettings(ctx.accountId, next)
    if (!saved.ok) return NextResponse.json({ error: saved.error }, { status: 503 })
    await auditConfigChange(auditCtx(req, ctx), 'config.channel_changed', { area: 'comment_reply_queue', fields })
    return NextResponse.json(next)
  } catch (err) {
    return toErrorResponse(err)
  }
}

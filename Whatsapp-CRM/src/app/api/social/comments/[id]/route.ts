import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { channelAuth, deleteAtMeta, loadComment } from '@/lib/meta/social-comments'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { emitToAccount } from '@/lib/socket'
import { claimComment, displayName, isUuid, releaseComment } from '@/lib/meta/comment-triage'
import { INTENTS, SENTIMENTS } from '@/lib/meta/comment-ai'
import { undoRuleHide } from '@/lib/meta/comment-rules'
import { hasMinRole, isAccountRole } from '@/lib/auth/roles'

/**
 * PATCH  /api/social/comments/[id]  { status: 'open' | 'done' } or { claim: 'claim' | 'release' } — agent+
 * DELETE /api/social/comments/[id]                              — supervisor+
 *
 * Only this workspace's comment (loaded with the account id). Delete removes
 * it at Meta first; our row is kept with deleted_at for the record.
 */

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'agent')
    const { id } = await params
    const body = (await req.json().catch(() => null)) as { status?: unknown; claim?: unknown; sentiment?: unknown; intent?: unknown; undo_rule_hide?: unknown } | null
    // The "someone is replying" lock: taken when the composer opens, renewed
    // every 30 s, released on send or close. Not audited — it changes no
    // business data and expires by itself after 2 minutes.
    if (body?.claim === 'claim' || body?.claim === 'release') {
      if (!isUuid(id)) return NextResponse.json({ error: 'Comment not found.' }, { status: 404 })
      if (body.claim === 'release') {
        await releaseComment(ctx.accountId, id, ctx.userId)
        emitToAccount(ctx.accountId, 'social_comment', { id })
        return NextResponse.json({ ok: true })
      }
      const r = await claimComment(ctx.accountId, id, ctx.userId)
      if (!r.ok) return NextResponse.json({ ok: false, holder_name: await displayName(ctx.accountId, r.holder) }, { status: 409 })
      emitToAccount(ctx.accountId, 'social_comment', { id })
      return NextResponse.json({ ok: true })
    }
    // A person corrects the AI read ("Wrong? Change"): kept, never overwritten by the AI.
    if (typeof body?.sentiment === 'string' || typeof body?.intent === 'string') {
      const sentiment = typeof body.sentiment === 'string' && (SENTIMENTS as readonly string[]).includes(body.sentiment) ? body.sentiment : null
      const intent = typeof body.intent === 'string' && (INTENTS as readonly string[]).includes(body.intent) ? body.intent : null
      if (!sentiment && !intent) return NextResponse.json({ error: 'Choose a valid reading.' }, { status: 400 })
      const c = await loadComment(ctx.accountId, id)
      if (!c) return NextResponse.json({ error: 'Comment not found.' }, { status: 404 })
      await prisma.$executeRaw`
        UPDATE social_comments SET sentiment = COALESCE(${sentiment}, sentiment), intent = COALESCE(${intent}, intent),
          ai_corrected_by = ${ctx.userId}::uuid, updated_at = now()
        WHERE id = ${c.id}::uuid AND account_id = ${ctx.accountId}::uuid`
      await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'social_comment', id: c.id, label: null }, meta: { ai_corrected: true, sentiment, intent } })
      emitToAccount(ctx.accountId, 'social_comment', { id: c.id })
      return NextResponse.json({ ok: true })
    }
    // Undo a moderation rule's hide (Hidden tab): show it again at Meta.
    if (body?.undo_rule_hide === true) {
      if (!isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'supervisor')) return NextResponse.json({ error: 'Only a supervisor or above can undo a rule.' }, { status: 403 })
      const r = await undoRuleHide(ctx.accountId, id)
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 })
      await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'social_comment', id, label: null }, meta: { rule_hide_undone: true } })
      emitToAccount(ctx.accountId, 'social_comment', { id })
      return NextResponse.json({ ok: true })
    }
    const status = body?.status === 'done' || body?.status === 'open' ? body.status : null
    if (!status) return NextResponse.json({ error: 'status must be open or done.' }, { status: 400 })
    const c = await loadComment(ctx.accountId, id)
    if (!c) return NextResponse.json({ error: 'Comment not found.' }, { status: 404 })
    await prisma.$executeRaw`UPDATE social_comments SET status = ${status}, updated_at = now() WHERE id = ${c.id}::uuid AND account_id = ${ctx.accountId}::uuid`
    await audit(auditCtx(req, ctx), { action: 'record.status_changed', target: { type: 'social_comment', id: c.id, label: null }, meta: { channel: c.channel, status } })
    emitToAccount(ctx.accountId, 'social_comment', { id: c.id })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'supervisor')
    const limit = checkRateLimit(`comment-mod:${ctx.userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)
    const { id } = await params
    const c = await loadComment(ctx.accountId, id)
    if (!c || c.deleted_at) return NextResponse.json({ error: 'Comment not found.' }, { status: 404 })
    if (c.kind === 'mention') return NextResponse.json({ error: 'This is a mention on someone else\'s post: you can reply to it, but not hide, delete or message privately.' }, { status: 400 })
    const auth = await channelAuth(ctx.accountId, c.channel)
    if (!auth) return NextResponse.json({ error: `${c.channel === 'instagram' ? 'Instagram' : 'Messenger'} is not connected.` }, { status: 400 })
    const r = await deleteAtMeta(c, auth)
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 502 })
    await prisma.$executeRaw`UPDATE social_comments SET deleted_at = now(), updated_at = now() WHERE id = ${c.id}::uuid AND account_id = ${ctx.accountId}::uuid`
    await audit(auditCtx(req, ctx), { action: 'message.deleted', target: { type: 'social_comment', id: c.id, label: null }, meta: { channel: c.channel, kind: 'comment' } })
    emitToAccount(ctx.accountId, 'social_comment', { id: c.id })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

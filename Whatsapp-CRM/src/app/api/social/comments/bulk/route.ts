import { NextResponse } from 'next/server'
import { hasMinRole, isAccountRole } from '@/lib/auth/roles'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { cleanPlain, isUuid } from '@/lib/meta/comment-triage'
import { emitToAccount } from '@/lib/socket'

/**
 * POST /api/social/comments/bulk — several comments at once, this workspace only.
 *   { ids: uuid[], action: 'done' | 'open' }                  — agent+
 *   { ids, action: 'assign', user_id: uuid | null }           — supervisor+ (the person must be in this workspace)
 *   { ids, action: 'label', label: string, remove?: boolean } — agent+
 * Hiding and deleting stay one at a time (they act on Instagram/Facebook).
 */
const MAX = 200

export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'agent')
    const body = (await req.json().catch(() => null)) as { ids?: unknown; action?: unknown; user_id?: unknown; label?: unknown; remove?: unknown } | null
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.filter(isUuid))].slice(0, MAX) : []
    if (ids.length === 0) return NextResponse.json({ error: 'Choose at least one comment.' }, { status: 400 })
    const action = body?.action
    let changed = 0

    if (action === 'done' || action === 'open') {
      changed = await prisma.$executeRaw`
        UPDATE social_comments SET status = ${action}, updated_at = now()
        WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`
    } else if (action === 'assign') {
      if (!isAccountRole(ctx.role) || !hasMinRole(ctx.role, 'supervisor')) {
        return NextResponse.json({ error: 'Only a supervisor or above can assign comments.' }, { status: 403 })
      }
      let userId: string | null = null
      if (body?.user_id !== null && body?.user_id !== undefined) {
        if (!isUuid(body.user_id)) return NextResponse.json({ error: 'Choose a teammate.' }, { status: 400 })
        const member = await prisma.profile.findFirst({ where: { user_id: body.user_id, account_id: ctx.accountId }, select: { user_id: true } })
        if (!member) return NextResponse.json({ error: 'That person is not in this workspace.' }, { status: 400 })
        userId = member.user_id
      }
      changed = await prisma.$executeRaw`
        UPDATE social_comments SET assigned_to = ${userId}::uuid, updated_at = now()
        WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`
    } else if (action === 'label') {
      const label = cleanPlain(body?.label, 30)
      if (!label) return NextResponse.json({ error: 'Type a label.' }, { status: 400 })
      changed = body?.remove === true
        ? await prisma.$executeRaw`
            UPDATE social_comments SET labels = array_remove(labels, ${label}), updated_at = now()
            WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`
        : await prisma.$executeRaw`
            UPDATE social_comments SET labels = CASE WHEN ${label} = ANY(labels) OR cardinality(labels) >= 10 THEN labels ELSE array_append(labels, ${label}) END, updated_at = now()
            WHERE account_id = ${ctx.accountId}::uuid AND id = ANY(${ids}::uuid[])`
    } else {
      return NextResponse.json({ error: "Action must be 'done', 'open', 'assign' or 'label'." }, { status: 400 })
    }

    await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'social_comment', id: ids[0], label: null }, meta: { bulk: true, count: ids.length, action } })
    for (const id of ids.slice(0, 50)) emitToAccount(ctx.accountId, 'social_comment', { id })
    return NextResponse.json({ ok: true, changed })
  } catch (err) {
    return toErrorResponse(err)
  }
}

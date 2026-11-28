import { NextResponse } from 'next/server'
import { hasMinRole, isAccountRole } from '@/lib/auth/roles'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { cleanPlain, isUuid, savedReplies, SAVED_REPLY_BODY_MAX, SAVED_REPLY_TITLE_MAX } from '@/lib/meta/comment-triage'

/**
 * Saved replies for comments (both languages: "Thank you" / "നന്ദി").
 *   GET                                   — the workspace's shared ones + your own
 *   POST   { title, body, personal? }     — your own (agent+), or shared (supervisor+)
 *   DELETE ?id=                           — your own, or a shared one (supervisor+)
 */
const MAX_PER_SCOPE = 60

export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    return NextResponse.json({ replies: await savedReplies(ctx.accountId, ctx.userId) })
  } catch (err) {
    return toErrorResponse(err)
  }
}

const canShare = (role: unknown) => isAccountRole(role) && hasMinRole(role, 'supervisor')

export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'agent')
    const body = (await req.json().catch(() => null)) as { title?: unknown; body?: unknown; personal?: unknown } | null
    const title = cleanPlain(body?.title, SAVED_REPLY_TITLE_MAX)
    const text = cleanPlain(body?.body, SAVED_REPLY_BODY_MAX)
    if (!title || !text) return NextResponse.json({ error: 'Give the reply a short name and its text.' }, { status: 400 })
    const personal = body?.personal === true || !canShare(ctx.role)
    const owner = personal ? ctx.userId : null
    const count = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM saved_replies WHERE account_id = ${ctx.accountId}::uuid
        AND ((${owner}::uuid IS NULL AND owner_id IS NULL) OR owner_id = ${owner}::uuid)`
    if ((count[0]?.n ?? 0) >= MAX_PER_SCOPE) return NextResponse.json({ error: `At most ${MAX_PER_SCOPE} saved replies here. Remove one first.` }, { status: 400 })
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO saved_replies (account_id, owner_id, title, body, position)
      VALUES (${ctx.accountId}::uuid, ${owner}::uuid, ${title}, ${text}, ${count[0]?.n ?? 0})
      RETURNING id::text AS id`
    await audit(auditCtx(req, ctx), { action: 'record.created', target: { type: 'saved_reply', id: rows[0]?.id ?? null, label: title }, meta: { shared: !personal } })
    return NextResponse.json({ reply: { id: rows[0]?.id, title, body: text, personal } })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'agent')
    const id = new URL(req.url).searchParams.get('id')
    if (!isUuid(id)) return NextResponse.json({ error: 'Saved reply not found.' }, { status: 404 })
    // Your own always; a shared one only for supervisor and above.
    const n = canShare(ctx.role)
      ? await prisma.$executeRaw`DELETE FROM saved_replies WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid AND (owner_id IS NULL OR owner_id = ${ctx.userId}::uuid)`
      : await prisma.$executeRaw`DELETE FROM saved_replies WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid AND owner_id = ${ctx.userId}::uuid`
    if (n === 0) return NextResponse.json({ error: 'Saved reply not found.' }, { status: 404 })
    await audit(auditCtx(req, ctx), { action: 'record.deleted', target: { type: 'saved_reply', id, label: null } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

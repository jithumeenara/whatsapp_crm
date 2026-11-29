import { NextResponse } from 'next/server'
import { requirePageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { prisma } from '@/lib/db'
import { cleanRule } from '@/lib/meta/comment-rules'
import { isUuid } from '@/lib/meta/comment-triage'

/**
 * Comment moderation rules (lib/meta/comment-rules.ts).
 *   GET                       — the rules, with what each did in the last 7 days and its
 *                               last matches (viewer+), plus this week's comment count
 *   POST   { name, mode, enabled, conditions, actions }   — admin+; a new rule starts in "observe"
 *   PATCH  ?id=  same body    — admin+
 *   DELETE ?id=               — admin+ (its run log goes with it; comments are untouched)
 */
const MAX_RULES = 50

export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT r.id::text AS id, r.name, r.enabled, r.mode, r.conditions, r.actions, r.created_at,
        (SELECT count(*)::int FROM comment_rule_runs x WHERE x.rule_id = r.id AND x.created_at > now() - interval '7 days') AS runs_7d,
        (SELECT count(*)::int FROM comment_rule_runs x WHERE x.rule_id = r.id AND x.observed AND x.created_at > now() - interval '7 days') AS observed_7d,
        (SELECT count(DISTINCT x.comment_id)::int FROM comment_rule_runs x WHERE x.rule_id = r.id AND x.created_at > now() - interval '7 days') AS matched_7d,
        (SELECT count(*)::int FROM comment_rule_runs x WHERE x.rule_id = r.id AND NOT x.ok AND x.created_at > now() - interval '7 days') AS failed_7d,
        -- The last few comments it matched: who, what they said, what it did
        -- (or would have done), and whether a lead was possible (a contact).
        (SELECT COALESCE(json_agg(t ORDER BY t.at DESC), '[]'::json) FROM (
           SELECT x.created_at AS at, x.action, x.observed, x.ok,
                  COALESCE(c.from_name, CASE WHEN c.from_username IS NOT NULL THEN '@' || c.from_username END) AS who,
                  left(COALESCE(c.text, ''), 120) AS text, c.channel, (c.contact_id IS NOT NULL) AS has_contact
           FROM comment_rule_runs x JOIN social_comments c ON c.id = x.comment_id AND c.account_id = r.account_id AND c.deleted_at IS NULL
           WHERE x.rule_id = r.id ORDER BY x.created_at DESC LIMIT 8) t) AS recent
      FROM comment_rules r WHERE r.account_id = ${ctx.accountId}::uuid ORDER BY r.position, r.created_at`
    // New comments this week, so each rule can say "matched X of N".
    const total = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM social_comments
      WHERE account_id = ${ctx.accountId}::uuid AND deleted_at IS NULL AND COALESCE(kind, 'comment') = 'comment' AND commented_at > now() - interval '7 days'`.catch(() => [])
    return NextResponse.json({ rules: rows, comments_7d: total[0]?.n ?? 0 })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const r = cleanRule(await req.json().catch(() => null))
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 })
    const n = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM comment_rules WHERE account_id = ${ctx.accountId}::uuid`
    if ((n[0]?.n ?? 0) >= MAX_RULES) return NextResponse.json({ error: `At most ${MAX_RULES} rules.` }, { status: 400 })
    if (r.actions.assign_to) {
      const member = await prisma.profile.findFirst({ where: { user_id: r.actions.assign_to, account_id: ctx.accountId }, select: { user_id: true } })
      if (!member) return NextResponse.json({ error: 'The person to assign to is not in this workspace.' }, { status: 400 })
    }
    // A new rule always starts by watching: it acts only once someone switches it on.
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO comment_rules (account_id, name, enabled, mode, conditions, actions, position, created_by)
      VALUES (${ctx.accountId}::uuid, ${r.name}, ${r.enabled}, 'observe', ${JSON.stringify(r.conditions)}::jsonb, ${JSON.stringify(r.actions)}::jsonb, ${n[0]?.n ?? 0}, ${ctx.userId}::uuid)
      RETURNING id::text AS id`
    await audit(auditCtx(req, ctx), { action: 'record.created', target: { type: 'comment_rule', id: rows[0]?.id ?? null, label: r.name }, meta: { actions: Object.keys(r.actions) } })
    return NextResponse.json({ id: rows[0]?.id, mode: 'observe' })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PATCH(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const id = new URL(req.url).searchParams.get('id')
    if (!isUuid(id)) return NextResponse.json({ error: 'Rule not found.' }, { status: 404 })
    const r = cleanRule(await req.json().catch(() => null))
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 })
    if (r.actions.assign_to) {
      const member = await prisma.profile.findFirst({ where: { user_id: r.actions.assign_to, account_id: ctx.accountId }, select: { user_id: true } })
      if (!member) return NextResponse.json({ error: 'The person to assign to is not in this workspace.' }, { status: 400 })
    }
    const n = await prisma.$executeRaw`
      UPDATE comment_rules SET name = ${r.name}, enabled = ${r.enabled}, mode = ${r.mode},
        conditions = ${JSON.stringify(r.conditions)}::jsonb, actions = ${JSON.stringify(r.actions)}::jsonb, updated_at = now()
      WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid`
    if (n === 0) return NextResponse.json({ error: 'Rule not found.' }, { status: 404 })
    await audit(auditCtx(req, ctx), { action: 'record.updated', target: { type: 'comment_rule', id, label: r.name }, meta: { mode: r.mode, enabled: r.enabled } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const id = new URL(req.url).searchParams.get('id')
    if (!isUuid(id)) return NextResponse.json({ error: 'Rule not found.' }, { status: 404 })
    const n = await prisma.$executeRaw`DELETE FROM comment_rules WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid`
    if (n === 0) return NextResponse.json({ error: 'Rule not found.' }, { status: 404 })
    await audit(auditCtx(req, ctx), { action: 'record.deleted', target: { type: 'comment_rule', id, label: null } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

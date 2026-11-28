import { NextResponse } from 'next/server'
import { requirePageAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { auditCtx } from '@/lib/audit'
import { auditConfigChange } from '@/lib/audit/config-change'
import { commentSettings, saveCommentSettings } from '@/lib/meta/comment-triage'

/**
 * Comment settings: first-response target (business minutes), AI read of
 * new comments (opt-in), single-key shortcuts (can be turned off).
 *   GET — anyone who can open Comments;  PUT — admin+, only the fields sent.
 */
export async function GET() {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    return NextResponse.json(await commentSettings(ctx.accountId))
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const body = (await req.json().catch(() => null)) as { sla_minutes?: unknown; ai_read?: unknown; shortcuts?: unknown } | null
    if (!body) return NextResponse.json({ error: 'Nothing to save.' }, { status: 400 })
    const cur = await commentSettings(ctx.accountId)
    const next = { ...cur }
    if ('sla_minutes' in body) {
      const n = Number(body.sla_minutes)
      if (!Number.isInteger(n) || n < 5 || n > 7 * 24 * 60) return NextResponse.json({ error: 'The reply target must be between 5 minutes and 7 days.' }, { status: 400 })
      next.sla_minutes = n
    }
    if ('ai_read' in body) {
      if (typeof body.ai_read !== 'boolean') return NextResponse.json({ error: 'ai_read must be true or false.' }, { status: 400 })
      next.ai_read = body.ai_read
    }
    if ('shortcuts' in body) {
      if (typeof body.shortcuts !== 'boolean') return NextResponse.json({ error: 'shortcuts must be true or false.' }, { status: 400 })
      next.shortcuts = body.shortcuts
    }
    await saveCommentSettings(ctx.accountId, next)
    await auditConfigChange(auditCtx(req, ctx), 'config.channel_changed', { area: 'comment_settings', fields: Object.keys(body).filter((k) => k in next), meta: next })
    return NextResponse.json(next)
  } catch (err) {
    return toErrorResponse(err)
  }
}

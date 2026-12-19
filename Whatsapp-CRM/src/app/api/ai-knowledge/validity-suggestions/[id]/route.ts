import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { invalidateKnowledge } from '@/lib/ai/knowledge-store'
import { decideValidity, ValidityConflict, ValidityNotFound } from '@/lib/ai/knowledge-insights/validity-review'
import { isUuid } from '@/lib/uuid'

/**
 * POST /api/ai-knowledge/validity-suggestions/[id]   { action: 'accept' | 'dismiss' }
 *
 * accept   sets the entry's end date to the suggested one, only while the
 *          entry has none (409 "This entry already has an end date" otherwise)
 * dismiss  never shows that date for that text again
 *
 * Either one is decided once: a second answer is 409 "Already decided".
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole('admin')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { action?: unknown } | null
    const action = body?.action
    if (action !== 'accept' && action !== 'dismiss') {
      return NextResponse.json({ error: 'Choose accept or dismiss.' }, { status: 400 })
    }
    const done = await decideValidity(ctx.accountId, ctx.userId, id, action)
    if (action === 'accept') invalidateKnowledge(done.ai_config_id)
    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'knowledge_source', id: done.item_id, label: done.item_name },
      meta: action === 'accept' ? { op: 'validity_accept', until: done.until.toISOString() } : { op: 'validity_dismiss' },
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof ValidityNotFound) return NextResponse.json({ error: err.message }, { status: 404 })
    if (err instanceof ValidityConflict) return NextResponse.json({ error: err.message }, { status: 409 })
    return toErrorResponse(err)
  }
}

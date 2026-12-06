import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { cleanQa, createQaEntry, QaInputError } from '@/lib/ai/knowledge-insights/qa'

/**
 * POST /api/ai-knowledge/insights/qa  { question, answer }
 *
 * "Add a Q&A" on a content gap. Same entry the Training tab makes, but
 * open to supervisors, who read the gaps. The fields are copied one by
 * one: audience is always 'customer' and the status starts as pending.
 */
export async function POST(req: Request) {
  try {
    const ctx = await requirePageAccess('/ai-quality', 'supervisor')
    const body = (await req.json().catch(() => null)) as { question?: unknown; answer?: unknown } | null
    if (!body) return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
    const qa = cleanQa(body.question, body.answer)
    const item = await createQaEntry(ctx.accountId, qa.question, qa.answer, 'content_gap')
    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'knowledge_source', id: item.id, label: item.name },
      meta: { kind: 'qa', from: 'content_gap' },
    })
    return NextResponse.json({ item }, { status: 201 })
  } catch (err) {
    if (err instanceof QaInputError) return NextResponse.json({ error: err.message }, { status: 400 })
    return toErrorResponse(err)
  }
}

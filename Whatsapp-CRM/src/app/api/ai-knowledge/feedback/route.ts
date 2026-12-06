import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { QaInputError } from '@/lib/ai/knowledge-insights/qa'
import { saveFeedback, type FeedbackAction } from '@/lib/ai/knowledge-insights/feedback'

/**
 * POST /api/ai-knowledge/feedback
 *   { message_id, correct_answer?, action?: 'none' | 'create' | 'update', item_id?, question? }
 *
 * "This answer is wrong" on an AI reply. Anybody who works the Inbox
 * (agent and above) may flag, an agent only in a chat assigned to them (as
 * in the Inbox); making or changing a Q&A entry from it needs a supervisor,
 * the same people who read the gaps. The question and the AI's words are
 * read from the stored message, never from the body.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ACTIONS: FeedbackAction[] = ['none', 'create', 'update']

export async function POST(req: Request) {
  try {
    const ctx = await requireRole('agent')
    const body = (await req.json().catch(() => null)) as {
      message_id?: unknown; correct_answer?: unknown; action?: unknown; item_id?: unknown; question?: unknown
    } | null
    if (!body || typeof body.message_id !== 'string' || !UUID.test(body.message_id)) {
      return NextResponse.json({ error: 'Choose the reply to flag.' }, { status: 400 })
    }
    const action = (typeof body.action === 'string' ? body.action : 'none') as FeedbackAction
    if (!ACTIONS.includes(action)) return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
    if (action !== 'none') await requireRole('supervisor')
    if (body.item_id !== undefined && body.item_id !== null && (typeof body.item_id !== 'string' || !UUID.test(body.item_id))) {
      return NextResponse.json({ error: 'Unknown Q&A entry.' }, { status: 400 })
    }

    const result = await saveFeedback({
      accountId: ctx.accountId,
      userId: ctx.userId,
      role: ctx.role,
      messageId: body.message_id,
      correctAnswer: typeof body.correct_answer === 'string' ? body.correct_answer : null,
      action,
      itemId: typeof body.item_id === 'string' ? body.item_id : null,
      question: typeof body.question === 'string' ? body.question : null,
    })
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
    await audit(auditCtx(req, ctx), {
      action: 'record.updated',
      target: { type: 'ai_reply_feedback', id: body.message_id, label: null },
      meta: { op: 'ai_answer_flagged', result: result.action },
    })
    return NextResponse.json({ ok: true, id: result.id, item_id: result.item_id, action: result.action }, { status: 201 })
  } catch (err) {
    if (err instanceof QaInputError) return NextResponse.json({ error: err.message }, { status: 400 })
    return toErrorResponse(err)
  }
}

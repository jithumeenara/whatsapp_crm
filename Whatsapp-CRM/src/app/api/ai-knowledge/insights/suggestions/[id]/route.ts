import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { audit, auditCtx } from '@/lib/audit'
import { cleanQa, createQaEntry, QaInputError } from '@/lib/ai/knowledge-insights/qa'
import { personalProblem } from '@/lib/ai/knowledge-insights/mask'
import { loadOwnContacts } from '@/lib/ai/knowledge-insights/own-contacts'
import { isUuid } from '@/lib/uuid'

/**
 * PATCH /api/ai-knowledge/insights/suggestions/[id]
 *   { action: 'approve', question?, answer? }  make the Q&A entry (edited text allowed)
 *   { action: 'dismiss' }                      never show it again
 *
 * The suggestion is claimed with a conditional update first, so two
 * people (or two clicks) approving it create one entry, not two.
 */

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/ai-quality', 'supervisor')
    const { id } = await params
    if (!isUuid(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const body = (await req.json().catch(() => null)) as { action?: unknown; question?: unknown; answer?: unknown } | null
    if (!body || (body.action !== 'approve' && body.action !== 'dismiss')) {
      return NextResponse.json({ error: 'Choose approve or dismiss.' }, { status: 400 })
    }

    const rows = await prisma.$queryRaw<Array<{ question: string; answer: string; source: string }>>(Prisma.sql`
      SELECT question, answer, source FROM knowledge_qa_suggestions
      WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid AND status = 'pending'
    `)
    const row = rows[0]
    if (!row) return NextResponse.json({ error: 'That suggestion was already handled.' }, { status: 404 })

    if (body.action === 'dismiss') {
      const n = await prisma.$executeRaw(Prisma.sql`
        UPDATE knowledge_qa_suggestions SET status = 'dismissed', decided_by = ${ctx.userId}::uuid, decided_at = now()
        WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid AND status = 'pending'
      `)
      return n === 1 ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'That suggestion was already handled.' }, { status: 409 })
    }

    const qa = cleanQa(body.question ?? row.question, body.answer ?? row.answer)
    // The edited text may carry personal details the masking never saw: refuse before the claim,
    // so the suggestion stays pending.
    // The mask placeholders and the business's own contact details are not personal data.
    const problem = personalProblem(`${qa.question}\n${qa.answer}`, [], await loadOwnContacts(ctx.accountId))
    if (problem) return NextResponse.json({ error: problem }, { status: 400 })
    const claimed = await prisma.$executeRaw(Prisma.sql`
      UPDATE knowledge_qa_suggestions SET status = 'approved', decided_by = ${ctx.userId}::uuid, decided_at = now()
      WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid AND status = 'pending'
    `)
    if (claimed !== 1) return NextResponse.json({ error: 'That suggestion was already handled.' }, { status: 409 })
    let item
    try {
      item = await createQaEntry(ctx.accountId, qa.question, qa.answer, row.source === 'owner_answer' ? 'owner_answer' : 'chat_suggestion', true)
    } catch (err) {
      // Give the suggestion back so it can be tried again.
      await prisma.$executeRaw(Prisma.sql`
        UPDATE knowledge_qa_suggestions SET status = 'pending', decided_by = NULL, decided_at = NULL
        WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid
      `)
      throw err
    }
    await prisma.$executeRaw(Prisma.sql`
      UPDATE knowledge_qa_suggestions SET item_id = ${item.id}::uuid
      WHERE id = ${id}::uuid AND account_id = ${ctx.accountId}::uuid
    `)
    await audit(auditCtx(req, ctx), {
      action: 'record.created',
      target: { type: 'knowledge_source', id: item.id, label: item.name },
      meta: { kind: 'qa', from: row.source === 'owner_answer' ? 'owner_answer' : 'chat_suggestion' },
    })
    return NextResponse.json({ item }, { status: 201 })
  } catch (err) {
    if (err instanceof QaInputError) return NextResponse.json({ error: err.message }, { status: 400 })
    return toErrorResponse(err)
  }
}

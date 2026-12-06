import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { chunkDocument } from '@/lib/ai/knowledge'

/**
 * GET /api/ai-knowledge/insights/chunks?id=<entry id>
 *
 * The pieces an entry is cut into for the assistant, read-only. Same
 * chunking function the trainer uses, so what is shown is what is stored.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_SHOWN = 200

export async function GET(req: Request) {
  try {
    const ctx = await requireRole('admin')
    const id = new URL(req.url).searchParams.get('id') ?? ''
    if (!UUID.test(id)) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
    const item = await prisma.aiKnowledgeItem.findFirst({
      where: { id, account_id: ctx.accountId },
      select: { id: true, kind: true, name: true, question: true, answer: true, content: true },
    })
    if (!item) return NextResponse.json({ error: 'Not found.' }, { status: 404 })

    const all =
      item.kind === 'qa'
        ? [{ title: item.question ?? item.name, text: item.answer ?? '' }].filter((c) => c.text)
        : item.content
          ? chunkDocument({ id: item.id, title: item.name, content: item.content })
          : []
    const chunks = all.slice(0, MAX_SHOWN).map((c, i) => ({ n: i + 1, title: c.title, text: c.text, characters: c.text.length }))
    return NextResponse.json({ total: all.length, chunks })
  } catch (err) {
    return toErrorResponse(err)
  }
}

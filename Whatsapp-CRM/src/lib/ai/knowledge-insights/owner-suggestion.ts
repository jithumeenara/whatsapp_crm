/**
 * An answer the owner typed to a customer's question, offered to the
 * knowledge review list (knowledge_qa_suggestions, the same list staff
 * approve, edit or dismiss under AI quality). It is never usable knowledge
 * until a person approves it there.
 *
 * Safe to call twice: one row per chat (unique index on account + chat), and
 * an earlier row that a person already decided is left alone. No next/server
 * imports, so the lead agent's engine can use it.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export type OwnerSuggestionResult = 'queued' | 'already_there'

export async function queueOwnerAnswerSuggestion(args: {
  accountId: string
  conversationId: string | null
  question: string
  answer: string
  userId: string
}): Promise<OwnerSuggestionResult> {
  const { accountId, conversationId, question, answer, userId } = args
  // A chat's earlier "nothing to learn here" placeholder (empty question) is replaced by the owner's own words.
  // Any suggestion with text (waiting, approved or dismissed) stays as it was.
  const n = conversationId
    ? await prisma.$executeRaw(Prisma.sql`
        INSERT INTO knowledge_qa_suggestions (account_id, conversation_id, question, answer, status, created_by, source)
        VALUES (${accountId}::uuid, ${conversationId}::uuid, ${question}, ${answer}, 'pending', ${userId}::uuid, 'owner_answer')
        ON CONFLICT (account_id, conversation_id) WHERE conversation_id IS NOT NULL
        DO UPDATE SET question = EXCLUDED.question, answer = EXCLUDED.answer, status = 'pending', source = 'owner_answer',
                      created_by = EXCLUDED.created_by, decided_by = NULL, decided_at = NULL
        WHERE knowledge_qa_suggestions.question = ''
      `)
    : await prisma.$executeRaw(Prisma.sql`
        INSERT INTO knowledge_qa_suggestions (account_id, conversation_id, question, answer, status, created_by, source)
        VALUES (${accountId}::uuid, NULL, ${question}, ${answer}, 'pending', ${userId}::uuid, 'owner_answer')
      `)
  return Number(n) > 0 ? 'queued' : 'already_there'
}

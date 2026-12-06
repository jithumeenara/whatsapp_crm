/**
 * "This answer is wrong" on an AI reply (Inbox → Sources).
 *
 * The question and the AI's words are read from the database here, not
 * taken from the request. A person can also give the right answer and
 * choose to make a new Q&A or replace an existing one with it.
 *
 * Rules kept here, not in the browser:
 *  - an agent can only flag a reply in a chat assigned to them (the same
 *    rule the Inbox uses to list it);
 *  - "replace" only accepts a Q&A entry this very reply was given, keeps
 *    that entry's question unless a new one is sent, and keeps its old
 *    text as a version;
 *  - a question that would be stored must carry no personal details: the
 *    customer's own wording is checked, not trusted.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { AI_AUTO_REPLY_SOURCE } from '@/lib/ai/auto-reply'
import { ensureAiMetaColumn } from '@/lib/ai/reply-sources'
import { cleanQa, createQaEntry, updateQaEntry } from './qa'
import { looksPersonal, maskPersonalData, nameWords } from './mask'

export const MAX_CORRECT = 5000

export type FeedbackAction = 'none' | 'create' | 'update'

export interface FeedbackInput {
  accountId: string
  userId: string
  /** The caller's account role. Left out, the narrowest view is used (an agent's). */
  role?: string
  messageId: string
  correctAnswer: string | null
  action: FeedbackAction
  /** For 'update': the Q&A entry to replace. */
  itemId?: string | null
  /** For 'create'/'update': the question to store (defaults to what the customer asked). */
  question?: string | null
}

export type FeedbackResult =
  | { ok: true; id: string; item_id: string | null; action: 'none' | 'created' | 'updated' }
  | { ok: false; status: number; error: string }

interface Found {
  question: string | null
  reply: string | null
  conversationId: string
  contactName: string | null
  /** Knowledge entry ids this reply was given (ai_meta.sources). */
  sourceIds: string[]
}

/** The ids of the knowledge entries recorded in a reply's ai_meta. Pure. */
export function sourceIdsOf(meta: unknown): string[] {
  const sources = (meta as { sources?: unknown } | null)?.sources
  if (!Array.isArray(sources)) return []
  const out: string[] = []
  for (const s of sources) {
    const id = (s as { id?: unknown } | null)?.id
    if (typeof id === 'string' && id) out.push(id)
  }
  return out
}

/**
 * The message, the customer's text just before it, and what it was given.
 * Looked up inside the account, and for an agent only inside chats
 * assigned to them: the rule the Inbox applies when it lists chats.
 */
async function questionBefore(accountId: string, userId: string, role: string | undefined, messageId: string): Promise<Found | null> {
  await ensureAiMetaColumn().catch(() => {})
  const narrow = role === undefined || role === 'agent' || role === 'viewer'
  const msg = await prisma.message.findFirst({
    where: {
      id: messageId,
      conversation: { account_id: accountId, ...(narrow ? { assigned_agent_id: userId } : {}) },
    },
    select: {
      conversation_id: true, created_at: true, sender_type: true, bot_source: true, content_text: true, ai_meta: true,
      conversation: { select: { contact: { select: { name: true } } } },
    },
  })
  if (!msg) return null
  const q = await prisma.message.findFirst({
    where: { conversation_id: msg.conversation_id, sender_type: 'customer', content_type: 'text', created_at: { lt: msg.created_at } },
    orderBy: { created_at: 'desc' },
    select: { content_text: true },
  })
  const isAi = msg.sender_type === 'bot' || msg.bot_source === AI_AUTO_REPLY_SOURCE
  return {
    question: q?.content_text?.trim() || null,
    reply: isAi ? msg.content_text ?? null : null,
    conversationId: msg.conversation_id,
    contactName: msg.conversation?.contact?.name ?? null,
    sourceIds: sourceIdsOf(msg.ai_meta),
  }
}

export async function saveFeedback(i: FeedbackInput): Promise<FeedbackResult> {
  const found = await questionBefore(i.accountId, i.userId, i.role, i.messageId)
  if (!found) return { ok: false, status: 404, error: 'That message was not found.' }
  if (found.reply === null) return { ok: false, status: 400, error: 'Only a reply written by the AI can be flagged.' }

  const correct = i.correctAnswer?.trim() || null
  if (correct && correct.length > MAX_CORRECT) return { ok: false, status: 400, error: `The right answer is too long: at most ${MAX_CORRECT} characters.` }

  // Pressing "create" twice on the same reply updates the entry the first
  // press made, instead of adding a second one.
  let madeByThisFlag = false
  if (i.action === 'create') {
    const prior = await prisma.$queryRaw<Array<{ item_id: string | null }>>(Prisma.sql`
      SELECT item_id FROM knowledge_answer_feedback
      WHERE account_id = ${i.accountId}::uuid AND message_id = ${i.messageId}::uuid
        AND reported_by = ${i.userId}::uuid AND action = 'created' AND item_id IS NOT NULL
    `)
    if (prior[0]?.item_id) { i = { ...i, action: 'update', itemId: prior[0].item_id }; madeByThisFlag = true }
  }

  let itemId: string | null = null
  let done: 'none' | 'created' | 'updated' = 'none'
  if (i.action === 'create' || i.action === 'update') {
    // "Replace" keeps the entry's own question unless a new one was sent.
    const sent = i.question?.trim() || null
    const keepsQuestion = i.action === 'update' && !sent
    const question = (sent || found.question || '').slice(0, 1000)
    if (i.action === 'update') {
      if (!i.itemId) return { ok: false, status: 400, error: 'Pick the Q&A entry to update.' }
      if (!madeByThisFlag && !found.sourceIds.includes(i.itemId)) {
        return { ok: false, status: 400, error: 'That Q&A entry was not used for this reply. Pick one of the entries listed under its sources.' }
      }
    }
    let qa
    try { qa = cleanQa(keepsQuestion ? 'keep' : question, correct) } catch (err) {
      return { ok: false, status: 400, error: err instanceof Error ? err.message : 'Add the right answer first.' }
    }
    // The question becomes knowledge anyone may be told. Names, numbers and dates in a
    // customer's own words stay out of it: write the question again, without them.
    if (!keepsQuestion) {
      const names = nameWords(found.contactName)
      // Anything the masking would change is personal, and so is anything it would still leave.
      if (maskPersonalData(question, names) !== question || looksPersonal(question, names)) {
        return { ok: false, status: 400, error: "The question has personal details in it (a name, phone number, date or code). Type the question yourself, without them." }
      }
    }
    if (i.action === 'create') {
      const item = await createQaEntry(i.accountId, qa.question, qa.answer, 'answer_feedback')
      itemId = item.id
      done = 'created'
    } else {
      const updated = await updateQaEntry(i.accountId, i.itemId as string, i.userId, keepsQuestion ? null : qa.question, qa.answer)
      if (!updated) return { ok: false, status: 404, error: 'That Q&A entry was not found.' }
      itemId = i.itemId as string
      done = 'updated'
    }
  }

  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    INSERT INTO knowledge_answer_feedback
      (account_id, message_id, conversation_id, reported_by, question, ai_answer, correct_answer, action, item_id)
    VALUES
      (${i.accountId}::uuid, ${i.messageId}::uuid, ${found.conversationId}::uuid, ${i.userId}::uuid,
       ${found.question}, ${found.reply}, ${correct}, ${done}, ${itemId}::uuid)
    ON CONFLICT (account_id, message_id, reported_by) WHERE message_id IS NOT NULL AND reported_by IS NOT NULL
    DO UPDATE SET correct_answer = EXCLUDED.correct_answer, action = EXCLUDED.action,
                  item_id = EXCLUDED.item_id, created_at = now()
    RETURNING id
  `)
  return { ok: true, id: rows[0]?.id ?? '', item_id: itemId, action: done }
}

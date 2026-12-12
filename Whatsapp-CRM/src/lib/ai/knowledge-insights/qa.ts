/**
 * One place that makes or updates a Q&A knowledge entry for the three
 * features that turn a chat into knowledge: "Add a Q&A" on a content
 * gap, approving a drafted suggestion, and fixing a wrong AI answer.
 * The fields and side effects match POST /api/ai-knowledge for kind 'qa'.
 */
import { prisma } from '@/lib/db'
import { invalidateKnowledge } from '@/lib/ai/knowledge-store'
import { scheduleKnowledgeRefresh } from '@/lib/ai/knowledge-refresh'
import { snapshotItemVersion } from './versions'

export const MAX_QUESTION = 1000
export const MAX_ANSWER = 5000

export class QaInputError extends Error {}

export function cleanQa(question: unknown, answer: unknown): { question: string; answer: string } {
  const q = typeof question === 'string' ? question.trim() : ''
  const a = typeof answer === 'string' ? answer.trim() : ''
  if (!q || !a) throw new QaInputError('A Q&A entry needs both a question and an answer.')
  if (q.length > MAX_QUESTION) throw new QaInputError(`The question is too long: at most ${MAX_QUESTION} characters.`)
  if (a.length > MAX_ANSWER) throw new QaInputError(`The answer is too long: at most ${MAX_ANSWER} characters.`)
  return { question: q, answer: a }
}

/** `reviewed`: a person already approved this text (the review list), so an owner answer is usable at once. */
export async function createQaEntry(accountId: string, question: string, answer: string, source = 'manual', reviewed = false) {
  const config = await prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } })
  if (!config) throw new QaInputError('Connect an AI provider first. The knowledge base belongs to your AI configuration.')
  const item = await prisma.aiKnowledgeItem.create({
    data: {
      ai_config_id: config.id,
      account_id: accountId,
      kind: 'qa',
      name: question.length > 80 ? `${question.slice(0, 77)}...` : question,
      source,
      question,
      answer,
      audience: 'customer',
      // An answer typed on a phone is not customer knowledge until somebody reviewed it: saved switched off.
      status: source === 'owner_answer' && !reviewed ? 'disabled' : 'pending',
    },
    select: { id: true, name: true, ai_config_id: true },
  })
  invalidateKnowledge(config.id)
  scheduleKnowledgeRefresh(accountId)
  return item
}

/**
 * Replaces a Q&A entry's answer, keeping the old one as a version. The
 * question is replaced only when one is given; `null` keeps the entry's own.
 */
export async function updateQaEntry(accountId: string, itemId: string, userId: string | null, question: string | null, answer: string) {
  const existing = await prisma.aiKnowledgeItem.findFirst({
    where: { id: itemId, account_id: accountId, kind: 'qa' },
    select: { id: true, ai_config_id: true },
  })
  if (!existing) return null
  await snapshotItemVersion(accountId, itemId, userId)
  const updated = await prisma.aiKnowledgeItem.updateMany({
    where: { id: itemId, account_id: accountId, kind: 'qa' },
    // Back to 'pending' so the new text is trained again.
    data: {
      ...(question !== null ? { question, name: question.length > 80 ? `${question.slice(0, 77)}...` : question } : {}),
      answer,
      status: 'pending',
    },
  })
  if (updated.count === 0) return null
  invalidateKnowledge(existing.ai_config_id)
  scheduleKnowledgeRefresh(accountId)
  return { id: itemId }
}

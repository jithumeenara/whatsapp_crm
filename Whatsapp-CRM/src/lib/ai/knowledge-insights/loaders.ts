/**
 * Database reads for the knowledge insights. Every query is scoped by
 * account_id and uses Prisma.sql tagged templates. Read-only.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { AI_AUTO_REPLY_SOURCE } from '@/lib/ai/auto-reply'
import { ensureAiMetaColumn } from '@/lib/ai/reply-sources'
import { chunkDocument } from '@/lib/ai/knowledge'
import type { QuestionEvent } from './cluster'
import type { EntryLite } from './health'
import type { KnowledgePiece } from './contradictions'

export interface Window { accountId: string; from: Date; to: Date }

/** Who the entry lists are for: supervisors see what customers can be told, admins see all. */
export type EntryScope = 'customer' | 'all'
/** The audiences a customer may be told (see knowledge-store: customer-visible). */
export const CUSTOMER_AUDIENCES = ['customer', 'both']

/** The most question rows read for one window, newest first. */
export const MAX_EVENTS = 5000

/** Handover reasons that mean "the knowledge did not have it". */
export const KNOWLEDGE_HANDOVER_REASONS = ['low_confidence', 'unsupported_details'] as const

/** An AI reply is "weak" when it matched nothing, matched poorly, or said something no source backs. */
export function replyIsWeak(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false
  const m = meta as { retrieval?: unknown; match?: unknown; unsupported?: unknown }
  if (m.retrieval === 'none') return true
  if (typeof m.match === 'number' && m.match < 0.5) return true
  return Array.isArray(m.unsupported) && m.unsupported.length > 0
}

interface AiRow { conversation_id: string; text: string; asked_at: Date; ai_meta: unknown }
interface HandoverRow { conversation_id: string | null; question: string; created_at: Date; reason: string }

const MAX_HANDOVER_TEXT = 500
const sameQuestionKey = (conversationId: string | null, text: string) =>
  `${conversationId ?? ''}|${text.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, MAX_HANDOVER_TEXT)}`

/**
 * One event per question. When the AI could not answer, the same customer
 * message shows up twice: as an AI reply (it said it would pass the chat on,
 * or answered weakly) and as a handover. It is counted once, as the handover.
 * Pure.
 */
export function mergeQuestionEvents(aiRows: AiRow[], handoverRows: HandoverRow[]): QuestionEvent[] {
  const handedOver = new Set(handoverRows.map((h) => sameQuestionKey(h.conversation_id, h.question)))
  const events: QuestionEvent[] = []
  for (const r of aiRows) {
    if (!r.text?.trim()) continue
    if (handedOver.has(sameQuestionKey(r.conversation_id, r.text))) continue
    events.push({ text: r.text, at: r.asked_at, outcome: replyIsWeak(r.ai_meta) ? 'weak' : 'answered' })
  }
  for (const h of handoverRows) events.push({ text: h.question, at: h.created_at, outcome: 'handover', reason: h.reason })
  return events
}

/** Every customer question the AI answered or gave up on in the window, newest first. */
export async function loadQuestionEvents(w: Window): Promise<QuestionEvent[]> {
  await ensureAiMetaColumn().catch(() => {})
  const [aiRows, handoverRows] = await Promise.all([
    // The inner query needs DISTINCT ON's own ordering (conversation, reply, newest question);
    // the newest-first order and the limit are applied outside it, so a busy window
    // cuts off its oldest questions and not an arbitrary set.
    prisma.$queryRaw<AiRow[]>(Prisma.sql`
      SELECT t.conversation_id, t.text, t.asked_at, t.ai_meta
      FROM (
        SELECT DISTINCT ON (r.conversation_id, r.created_at)
               r.conversation_id, q.content_text AS text, q.created_at AS asked_at, r.ai_meta, r.created_at AS replied_at
        FROM (
          SELECT m.conversation_id, m.created_at, m.ai_meta
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE c.account_id = ${w.accountId}::uuid
            AND m.bot_source = ${AI_AUTO_REPLY_SOURCE}
            AND m.created_at >= ${w.from}
            AND m.created_at <  ${w.to}
        ) r
        JOIN messages q
          ON q.conversation_id = r.conversation_id
         AND q.sender_type = 'customer'
         AND q.content_type = 'text'
         AND q.created_at < r.created_at
        ORDER BY r.conversation_id, r.created_at, q.created_at DESC
      ) t
      ORDER BY t.replied_at DESC
      LIMIT ${MAX_EVENTS}::int
    `),
    prisma.$queryRaw<HandoverRow[]>(Prisma.sql`
      SELECT conversation_id, question, created_at, reason
      FROM ai_handovers
      WHERE account_id = ${w.accountId}::uuid
        AND question IS NOT NULL AND btrim(question) <> ''
        AND reason IN (${Prisma.join([...KNOWLEDGE_HANDOVER_REASONS])})
        AND created_at >= ${w.from}
        AND created_at <  ${w.to}
      ORDER BY created_at DESC
      LIMIT ${MAX_EVENTS}::int
    `).catch((err) => {
      // A server that has not run migration 163 has no handover log yet.
      console.error('[knowledge-insights] handovers not read:', err instanceof Error ? err.message : err)
      return [] as HandoverRow[]
    }),
  ])
  return mergeQuestionEvents(aiRows, handoverRows)
}

export async function loadEntries(accountId: string, scope: EntryScope = 'customer'): Promise<EntryLite[]> {
  return prisma.aiKnowledgeItem.findMany({
    where: { account_id: accountId, ...(scope === 'customer' ? { audience: { in: CUSTOMER_AUDIENCES } } : {}) },
    select: { id: true, name: true, kind: true, status: true, created_at: true, effective_until: true },
    orderBy: { updated_at: 'desc' },
    take: 2000,
  })
}

/** Knowledge entry ids that an AI reply cited in the last `days` days. */
export async function loadCitedEntryIds(accountId: string, days: number): Promise<Set<string>> {
  await ensureAiMetaColumn().catch(() => {})
  const since = new Date(Date.now() - days * 86_400_000)
  const rows = await prisma.$queryRaw<Array<{ id: string | null }>>(Prisma.sql`
    SELECT DISTINCT s.value ->> 'id' AS id
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(m.ai_meta -> 'sources') = 'array' THEN m.ai_meta -> 'sources' ELSE '[]'::jsonb END
    ) AS s(value)
    WHERE c.account_id = ${accountId}::uuid
      AND m.ai_meta IS NOT NULL
      AND m.created_at >= ${since}
  `)
  return new Set(rows.map((r) => r.id).filter((x): x is string => !!x))
}

/** Q&A pairs and text chunks, for the disagreement check. Not tables of people. */
export async function loadPieces(accountId: string, scope: EntryScope = 'customer'): Promise<KnowledgePiece[]> {
  const items = await prisma.aiKnowledgeItem.findMany({
    where: {
      account_id: accountId,
      status: { not: 'disabled' },
      kind: { in: ['qa', 'text', 'document', 'website'] },
      ...(scope === 'customer' ? { audience: { in: CUSTOMER_AUDIENCES } } : {}),
    },
    select: { id: true, name: true, kind: true, question: true, answer: true, content: true, effective_from: true, effective_until: true },
    take: 500,
  })
  const pieces: KnowledgePiece[] = []
  for (const it of items) {
    if (it.kind === 'qa') {
      if (it.question && it.answer) {
        pieces.push({ entryId: it.id, entryName: it.name, kind: 'qa', subject: it.question, body: it.answer, effectiveFrom: it.effective_from, effectiveUntil: it.effective_until })
      }
      continue
    }
    if (!it.content) continue
    for (const c of chunkDocument({ id: it.id, title: it.name, content: it.content })) {
      pieces.push({ entryId: it.id, entryName: it.name, kind: 'chunk', subject: c.text, body: c.text, effectiveFrom: it.effective_from, effectiveUntil: it.effective_until })
    }
  }
  return pieces
}

export async function countWrongAnswerFlags(accountId: string, from: Date, to: Date): Promise<number> {
  try {
    const rows = await prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
      SELECT COUNT(*) AS n FROM knowledge_answer_feedback
      WHERE account_id = ${accountId}::uuid AND created_at >= ${from} AND created_at < ${to}
    `)
    return Number(rows[0]?.n ?? 0)
  } catch (err) {
    console.error('[knowledge-insights] feedback count not read:', err instanceof Error ? err.message : err)
    return 0
  }
}

/**
 * Q&A drafted from chats where a staff member answered a customer well.
 *
 * Run only when somebody presses "Find suggestions": one bounded search
 * of finished chats, one batched model call, nothing in the background.
 * Candidate chats are those where a customer asked something, a staff
 * member replied at length, the assistant took no part, and the chat is
 * resolved or closed. Names, phone numbers, e-mails, links, id numbers and
 * personal amounts are masked in code before the model sees anything, and
 * a draft that still carries personal data is thrown away.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { generateAiReplyWithFallback } from '@/lib/ai/providers/registry'
import { aiBudgetState } from '@/lib/ai/budget'
import { recordAiUsage } from '@/lib/ai/usage'
import { looksPersonal, maskPersonalData, nameWords } from './mask'

export const MAX_CHATS = 12
export const SEARCH_DAYS = 60
const MIN_QUESTION = 12
const MIN_REPLY = 40
const MAX_TEXT = 600
const MESSAGE_LIMIT = 4000

export interface ChatPair {
  conversationId: string
  question: string
  reply: string
  names: string[]
}

interface MessageRow {
  conversation_id: string
  sender_type: string
  content_text: string | null
  created_at: Date
  contact_name: string | null
  agent_name: string | null
}

/** First customer question followed by a real staff reply, per chat. Pure. */
export function pairsFromMessages(rows: MessageRow[]): ChatPair[] {
  const byChat = new Map<string, MessageRow[]>()
  for (const r of rows) {
    const list = byChat.get(r.conversation_id) ?? []
    list.push(r)
    byChat.set(r.conversation_id, list)
  }
  const out: ChatPair[] = []
  for (const [conversationId, msgs] of byChat) {
    msgs.sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
    const names = nameWords(msgs.find((m) => m.contact_name)?.contact_name, ...msgs.map((m) => m.agent_name))
    for (let i = 0; i < msgs.length; i++) {
      const q = msgs[i]
      const text = (q.content_text ?? '').trim()
      if (q.sender_type !== 'customer' || text.length < MIN_QUESTION) continue
      const reply = msgs.slice(i + 1).find((m) => m.sender_type === 'agent' && (m.content_text ?? '').trim().length >= MIN_REPLY)
      if (!reply) continue
      out.push({ conversationId, question: text.slice(0, MAX_TEXT), reply: (reply.content_text ?? '').trim().slice(0, MAX_TEXT), names })
      break
    }
  }
  return out
}

/** What the model is shown for one chat: masked text only. Pure. */
export function maskedPair(p: ChatPair): { question: string; reply: string } {
  return { question: maskPersonalData(p.question, p.names), reply: maskPersonalData(p.reply, p.names) }
}

const SYSTEM = [
  'You help a business turn good staff answers into reusable FAQ entries.',
  'Each numbered item is a customer question and the answer our staff gave. Personal details were removed and replaced with placeholders such as [name], [phone], [amount].',
  'For each item decide if the answer is general knowledge any customer could be told (a policy, price list, timing, process, location, document list).',
  'Skip the item if it depends on one person: their own order, payment, balance, booking, complaint, or anything with a placeholder in it.',
  'Otherwise write a clean question in the customer\'s own language and a short, complete answer using only what the staff answer said. Do not add facts. Never include names, phone numbers, e-mail addresses or placeholders.',
  'Reply with ONLY a JSON array, no prose: [{"i": 1, "question": "...", "answer": "..."}]. Leave out skipped items. [] if none.',
].join('\n')

export function suggestionPrompt(pairs: Array<{ question: string; reply: string }>): string {
  return pairs.map((p, i) => `${i + 1}. Customer: ${p.question}\nStaff: ${p.reply}`).join('\n\n')
}

/**
 * Reads the model's JSON, tolerating code fences, and drops anything
 * unusable or personal. `namesByItem[i - 1]` are the names of item i's chat:
 * a draft that brings one back is dropped. Pure.
 */
export function parseDrafts(reply: string, count: number, namesByItem: string[][] = []): Array<{ i: number; question: string; answer: string }> {
  const json = reply.replace(/```(?:json)?/gi, '').trim()
  const start = json.indexOf('[')
  const end = json.lastIndexOf(']')
  if (start === -1 || end <= start) return []
  let arr: unknown
  try { arr = JSON.parse(json.slice(start, end + 1)) } catch { return [] }
  if (!Array.isArray(arr)) return []
  const seen = new Set<number>()
  const out: Array<{ i: number; question: string; answer: string }> = []
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue
    const o = x as { i?: unknown; question?: unknown; answer?: unknown }
    const i = Number(o.i)
    const question = typeof o.question === 'string' ? o.question.trim() : ''
    const answer = typeof o.answer === 'string' ? o.answer.trim() : ''
    if (!Number.isInteger(i) || i < 1 || i > count || seen.has(i)) continue
    if (question.length < 5 || answer.length < 10 || question.length > 1000 || answer.length > 5000) continue
    const names = namesByItem[i - 1] ?? []
    if (looksPersonal(question, names) || looksPersonal(answer, names)) continue
    seen.add(i)
    out.push({ i, question, answer })
  }
  return out
}

/**
 * Which candidate chats to read now and which to mark as "nothing to learn
 * here". A chat is only dismissed when it has no usable question and reply
 * at all. A chat that has one but is past the per-run cap is left alone,
 * so the next run reads it. Pure.
 */
export function splitCandidates(
  candidateIds: string[],
  allPairs: ChatPair[],
  cap = MAX_CHATS,
): { pairs: ChatPair[]; dismiss: string[] } {
  const withPair = new Set(allPairs.map((p) => p.conversationId))
  // Candidates arrive newest first; keep that order when taking the first `cap`.
  const rank = new Map(candidateIds.map((id, i) => [id, i]))
  const ordered = [...allPairs].sort((a, b) => (rank.get(a.conversationId) ?? 0) - (rank.get(b.conversationId) ?? 0))
  return {
    pairs: ordered.slice(0, cap),
    dismiss: candidateIds.filter((id) => !withPair.has(id)),
  }
}

export type FindResult =
  | { ok: true; created: number; searched: number }
  | { ok: false; status: number; error: string }

export async function findSuggestions(accountId: string, userId: string): Promise<FindResult> {
  const aiConfig = await prisma.aiConfig.findUnique({ where: { account_id: accountId } })
  if (!aiConfig) return { ok: false, status: 400, error: 'AI is not set up. An admin can turn it on in Settings, AI.' }

  const budget = await aiBudgetState(accountId)
  if (budget.over) return { ok: false, status: 402, error: "This month's AI budget is used up. Raise the limit in Settings, AI Config, Usage to find suggestions." }

  const since = new Date(Date.now() - SEARCH_DAYS * 86_400_000)
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT c.id
    FROM conversations c
    WHERE c.account_id = ${accountId}::uuid
      AND c.status IN ('resolved', 'closed')
      AND c.last_message_at >= ${since}
      AND NOT EXISTS (SELECT 1 FROM knowledge_qa_suggestions s WHERE s.account_id = c.account_id AND s.conversation_id = c.id)
      AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.sender_type = 'agent' AND m.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND (m.sender_type = 'bot' OR m.bot_source IS NOT NULL))
    ORDER BY c.last_message_at DESC
    LIMIT ${MAX_CHATS * 3}::int
  `)
  if (candidates.length === 0) return { ok: true, created: 0, searched: 0 }

  const rows = await prisma.$queryRaw<MessageRow[]>(Prisma.sql`
    SELECT m.conversation_id, m.sender_type, m.content_text, m.created_at,
           ct.name AS contact_name, p.full_name AS agent_name
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN contacts ct ON ct.id = c.contact_id
    LEFT JOIN profiles p ON p.user_id = m.sender_id
    WHERE c.account_id = ${accountId}::uuid
      AND m.conversation_id IN (${Prisma.join(candidates.map((c) => c.id))})
      AND m.sender_type IN ('customer', 'agent')
      AND m.content_type = 'text'
      AND m.deleted_at IS NULL
    ORDER BY m.conversation_id, m.created_at
    LIMIT ${MESSAGE_LIMIT}::int
  `)
  const { pairs, dismiss } = splitCandidates(candidates.map((c) => c.id), pairsFromMessages(rows))

  // Chats with no usable question and reply are recorded as dismissed, so
  // the next search does not read them again. Chats that were simply not
  // reached because of the per-run cap stay available for the next run, and
  // so does everything when the message read hit its limit (a long chat may
  // have been cut short and only looks empty).
  const skipped = rows.length >= MESSAGE_LIMIT ? [] : dismiss
  for (const id of skipped) {
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO knowledge_qa_suggestions (account_id, conversation_id, question, answer, status, created_by)
      VALUES (${accountId}::uuid, ${id}::uuid, '', '', 'dismissed', ${userId}::uuid)
      ON CONFLICT DO NOTHING
    `)
  }
  if (pairs.length === 0) return { ok: true, created: 0, searched: candidates.length }

  const masked = pairs.map(maskedPair)
  const started = Date.now()
  let result
  try {
    result = await generateAiReplyWithFallback(
      { ...aiConfig, temperature: 0.2, max_tokens: 1800 },
      SYSTEM,
      suggestionPrompt(masked),
    )
  } catch (err) {
    console.error('[knowledge-suggest] model call failed:', err instanceof Error ? err.message : err)
    return { ok: false, status: 502, error: 'The AI could not look at those chats right now. Try again in a minute.' }
  }
  void recordAiUsage({
    accountId, provider: result.usedProvider, model: result.usedModel ?? 'unknown',
    feature: 'knowledge_suggest', userId, tokens: result.usage, latencyMs: Date.now() - started,
  })

  const drafts = parseDrafts(result.reply ?? '', pairs.length, pairs.map((p) => p.names))
  const drafted = new Set<number>()
  let created = 0
  for (const d of drafts) {
    drafted.add(d.i)
    const inserted = await prisma.$executeRaw(Prisma.sql`
      INSERT INTO knowledge_qa_suggestions (account_id, conversation_id, question, answer, status, created_by)
      VALUES (${accountId}::uuid, ${pairs[d.i - 1].conversationId}::uuid, ${d.question}, ${d.answer}, 'pending', ${userId}::uuid)
      ON CONFLICT DO NOTHING
    `)
    created += Number(inserted)
  }
  // Read, judged not general (or personal), and not suggested: not read again.
  for (let i = 0; i < pairs.length; i++) {
    if (drafted.has(i + 1)) continue
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO knowledge_qa_suggestions (account_id, conversation_id, question, answer, status, created_by)
      VALUES (${accountId}::uuid, ${pairs[i].conversationId}::uuid, '', '', 'dismissed', ${userId}::uuid)
      ON CONFLICT DO NOTHING
    `)
  }
  return { ok: true, created, searched: candidates.length }
}

export interface SuggestionRow { id: string; question: string; answer: string; conversation_id: string | null; created_at: Date; source: string }

export async function listPendingSuggestions(accountId: string): Promise<SuggestionRow[]> {
  return prisma.$queryRaw<SuggestionRow[]>(Prisma.sql`
    SELECT id, question, answer, conversation_id, created_at, source
    FROM knowledge_qa_suggestions
    WHERE account_id = ${accountId}::uuid AND status = 'pending' AND question <> ''
    ORDER BY created_at DESC
    LIMIT 50
  `)
}

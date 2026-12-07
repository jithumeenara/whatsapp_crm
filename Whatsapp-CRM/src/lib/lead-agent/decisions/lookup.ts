/**
 * Two small reads the channel adapters need that the core's contract does
 * not offer: finding a decision from the 12-character reference in a button,
 * and the message ids the adapters remembered for it. Both are plain
 * parameterised SQL scoped by account; they never write.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export interface DecisionRef {
  id: string
  /** The options stored with the decision (question.options). */
  options: Array<{ key?: unknown }>
}

/** Decisions of this account whose uuid starts with `ref` (12 hex characters, already validated). */
export async function candidatesByRef(accountId: string, ref: string): Promise<DecisionRef[]> {
  if (!/^[0-9a-f]{12}$/.test(ref)) return []
  const rows = await prisma.$queryRaw<Array<{ id: string; question: unknown }>>(
    Prisma.sql`SELECT id::text AS id, question FROM lead_agent_decisions
               WHERE account_id = ${accountId}::uuid AND replace(id::text, '-', '') LIKE ${`${ref}%`}
               LIMIT 3`,
  )
  return rows.map((r) => {
    const q = r.question && typeof r.question === 'object' ? (r.question as { options?: unknown }) : {}
    return { id: r.id, options: Array.isArray(q.options) ? (q.options as Array<{ key?: unknown }>) : [] }
  })
}

export interface RememberedMessage {
  channel: 'telegram' | 'whatsapp'
  recipientKey: string
  messageId: string
}

/**
 * Reads whatever shape the core stored message ids in (reply_ref):
 *   { telegram: { "<recipientKey>": "<id>" | ["<id>"] }, whatsapp: { … } }
 *   or a list of { channel, recipientKey, messageId }.
 */
export function messagesFromReplyRef(ref: unknown): RememberedMessage[] {
  const out: RememberedMessage[] = []
  const push = (channel: unknown, recipientKey: unknown, id: unknown) => {
    if ((channel !== 'telegram' && channel !== 'whatsapp') || typeof recipientKey !== 'string' || !recipientKey) return
    if (typeof id === 'string' || typeof id === 'number') out.push({ channel, recipientKey, messageId: String(id) })
  }
  if (Array.isArray(ref)) {
    for (const e of ref) {
      if (e && typeof e === 'object') {
        const x = e as Record<string, unknown>
        push(x.channel, x.recipientKey ?? x.recipient_key, x.messageId ?? x.message_id)
      }
    }
    return out
  }
  if (!ref || typeof ref !== 'object') return out
  for (const channel of ['telegram', 'whatsapp'] as const) {
    const per = (ref as Record<string, unknown>)[channel]
    if (!per || typeof per !== 'object' || Array.isArray(per)) continue
    for (const [recipientKey, value] of Object.entries(per as Record<string, unknown>)) {
      if (Array.isArray(value)) for (const id of value) push(channel, recipientKey, id)
      else push(channel, recipientKey, value)
    }
  }
  return out
}

export async function rememberedMessages(accountId: string, decisionId: string): Promise<RememberedMessage[]> {
  const rows = await prisma.$queryRaw<Array<{ reply_ref: unknown }>>(
    Prisma.sql`SELECT reply_ref FROM lead_agent_decisions WHERE id = ${decisionId}::uuid AND account_id = ${accountId}::uuid`,
  )
  return messagesFromReplyRef(rows[0]?.reply_ref)
}

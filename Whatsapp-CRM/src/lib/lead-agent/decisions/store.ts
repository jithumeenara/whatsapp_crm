/**
 * Reads and writes of lead_agent_decisions. Every query carries account_id;
 * every state change is a conditional update on status, so exactly one
 * writer wins. No next/server imports (the sweep started by server.ts uses
 * this).
 */
import { Prisma } from '@prisma/client'
import type { LeadAgentDecision } from '@prisma/client'
import { prisma } from '@/lib/db'
import type { DecisionKind, DecisionLevel, DecisionOption } from './contract'

export type DecisionRow = LeadAgentDecision

/** Statuses in which a question is still open. */
export const OPEN_STATUSES = ['pending', 'snoozed'] as const

export interface StoredQuestion {
  headline: string
  fields: Array<{ label: string; value: string }>
  /** What is on offer now, in the order it is shown (agent picks are matched by their position here). */
  options: DecisionOption[]
  /** unknown_answer: the customer's question, numbers masked. */
  customer_question?: string
  /** While the Send/Edit confirmation or the agent list is shown: the options to go back to. */
  base_options?: DecisionOption[]
}

export interface StoredAnswer {
  option?: string
  /** unknown_answer: the owner's reply waiting for Send/Edit. */
  pending_reply?: string
  /** Who wrote the pending reply: only they may send it. */
  pending_by?: string
  /** Counts the typed replies, so the buttons of an older one can be refused. */
  pending_v?: number
  /** What was sent (after Send). */
  reply?: string
  /** The agent chosen. */
  user_id?: string
  /** A short note of what happened. */
  note?: string
  [k: string]: unknown
}

export function questionOf(row: Pick<DecisionRow, 'question'>): StoredQuestion {
  const q = (row.question && typeof row.question === 'object' ? row.question : {}) as Partial<StoredQuestion>
  return {
    headline: typeof q.headline === 'string' ? q.headline : '',
    fields: Array.isArray(q.fields) ? q.fields.filter((f) => f && typeof f.label === 'string' && typeof f.value === 'string') : [],
    options: Array.isArray(q.options) ? q.options.filter((o) => o && typeof o.key === 'string' && typeof o.label === 'string') : [],
    ...(typeof q.customer_question === 'string' ? { customer_question: q.customer_question } : {}),
    ...(Array.isArray(q.base_options) ? { base_options: q.base_options } : {}),
  }
}

export function answerOf(row: Pick<DecisionRow, 'answer'>): StoredAnswer {
  return (row.answer && typeof row.answer === 'object' && !Array.isArray(row.answer) ? row.answer : {}) as StoredAnswer
}

export const isOpen = (row: Pick<DecisionRow, 'status'>): boolean => (OPEN_STATUSES as readonly string[]).includes(row.status)

import { isUuid } from '@/lib/uuid'
export { isUuid }

export async function getDecision(accountId: string, id: string): Promise<DecisionRow | null> {
  if (!isUuid(id)) return null
  return prisma.leadAgentDecision.findFirst({ where: { id, account_id: accountId } })
}

export interface NewDecision {
  accountId: string
  kind: DecisionKind
  urgent: boolean
  leadId: string | null
  conversationId: string | null
  contactId: string | null
  question: StoredQuestion
  recommendation?: Record<string, unknown> | null
  dedupeKey: string
  /** Status to start in (a make_lead that the AI ruled out is recorded as 'cancelled', so it is never classified again). */
  status?: 'pending' | 'cancelled'
  answer?: StoredAnswer | null
  escalateAt?: Date | null
  defaultAt?: Date | null
  notifiedAt?: Date | null
}

/** Inserts a decision. null = this workspace already has one with that dedupe key. */
export async function insertDecision(a: NewDecision): Promise<DecisionRow | null> {
  try {
    return await prisma.leadAgentDecision.create({
      data: {
        account_id: a.accountId,
        kind: a.kind,
        urgent: a.urgent,
        lead_id: a.leadId,
        conversation_id: a.conversationId,
        contact_id: a.contactId,
        question: a.question as unknown as Prisma.InputJsonValue,
        ...(a.recommendation ? { recommendation: a.recommendation as Prisma.InputJsonValue } : {}),
        dedupe_key: a.dedupeKey,
        ...(a.status ? { status: a.status } : {}),
        ...(a.answer ? { answer: a.answer as Prisma.InputJsonValue } : {}),
        escalate_at: a.escalateAt ?? null,
        default_at: a.defaultAt ?? null,
        notified_at: a.notifiedAt ?? null,
      },
    })
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') return null
    throw err
  }
}

/** The open decision for this lead and kind, if any (only one is open at a time). */
export async function findOpenFor(accountId: string, leadId: string, kind: DecisionKind): Promise<DecisionRow | null> {
  return prisma.leadAgentDecision.findFirst({
    where: { account_id: accountId, lead_id: leadId, kind, status: { in: [...OPEN_STATUSES] } },
  })
}

/** A person already answered this lead and kind (the default does not count): do not ask again. */
export async function wasAnsweredByPerson(accountId: string, leadId: string, kind: DecisionKind): Promise<boolean> {
  const n = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, lead_id: leadId, kind, status: 'answered', decided_via: { in: ['telegram', 'whatsapp', 'app'] } },
  })
  return n > 0
}

/**
 * Takes the decision: pending/snoozed -> answered, only if it is still open.
 * true = this call won; false = somebody else already did.
 */
export async function claimAnswered(accountId: string, id: string, by: { userId: string; via: 'telegram' | 'whatsapp' | 'app' | 'auto' }, answer: StoredAnswer, now: Date, onlyIfPendingReply?: string): Promise<boolean> {
  const r = await prisma.leadAgentDecision.updateMany({
    where: {
      id, account_id: accountId, status: { in: [...OPEN_STATUSES] },
      // Sending: the claim holds only while the stored reply is still the text that was checked.
      ...(onlyIfPendingReply === undefined ? {} : { answer: { path: ['pending_reply'], equals: onlyIfPendingReply } }),
    },
    data: { status: 'answered', answer: answer as Prisma.InputJsonValue, decided_by: by.userId, decided_via: by.via, decided_at: now, snooze_until: null },
  })
  return r.count > 0
}

/** Puts a claimed decision back to pending (the action after the claim failed, so nothing happened). */
export async function revertClaim(accountId: string, id: string, answer: StoredAnswer | null): Promise<void> {
  await prisma.leadAgentDecision.updateMany({
    where: { id, account_id: accountId, status: 'answered' },
    data: {
      status: 'pending', decided_by: null, decided_via: null, decided_at: null,
      answer: answer === null ? Prisma.DbNull : (answer as Prisma.InputJsonValue),
    },
  })
}

/** The sweep's default: pending -> defaulted, only while still open. */
export async function claimDefaulted(accountId: string, id: string, note: string, now: Date): Promise<boolean> {
  const r = await prisma.leadAgentDecision.updateMany({
    where: { id, account_id: accountId, status: 'pending' },
    data: { status: 'defaulted', answer: { note } as Prisma.InputJsonValue, decided_via: 'default', decided_at: now, snooze_until: null },
  })
  return r.count > 0
}

/** The default could not be completed (its follow-up was not made): back to pending, so the next sweep tries again. */
export async function reopenDefaulted(accountId: string, id: string): Promise<void> {
  await prisma.leadAgentDecision.updateMany({
    where: { id, account_id: accountId, status: 'defaulted' },
    data: { status: 'pending', answer: Prisma.DbNull, decided_via: null, decided_at: null },
  })
}

/** A decision that is no longer needed (the lead was assigned, won or lost, or the chat is gone). */
export async function cancelDecision(accountId: string, id: string, status: 'cancelled' | 'expired', note: string, now: Date): Promise<boolean> {
  const r = await prisma.leadAgentDecision.updateMany({
    where: { id, account_id: accountId, status: { in: [...OPEN_STATUSES] } },
    data: { status, answer: { note } as Prisma.InputJsonValue, decided_at: now, snooze_until: null },
  })
  return r.count > 0
}

/** Snooze: only while open; the escalate and default clocks move by the same time. */
export async function snoozeDecision(accountId: string, row: DecisionRow, minutes: number, now: Date): Promise<boolean> {
  const until = new Date(now.getTime() + minutes * 60_000)
  const shift = (d: Date | null) => (d ? new Date(Math.max(d.getTime(), now.getTime()) + minutes * 60_000) : null)
  const r = await prisma.leadAgentDecision.updateMany({
    where: { id: row.id, account_id: accountId, status: { in: [...OPEN_STATUSES] } },
    data: { status: 'snoozed', snooze_until: until, escalate_at: shift(row.escalate_at), default_at: shift(row.default_at) },
  })
  return r.count > 0
}

/** Replaces the stored question (options change during Send/Edit and the agent list), only while open. */
export async function updateQuestion(accountId: string, id: string, question: StoredQuestion, answer?: StoredAnswer | null, cond: { ifVersion?: number | null; ifAnswer?: StoredAnswer | null } = {}): Promise<boolean> {
  const r = await prisma.leadAgentDecision.updateMany({
    where: {
      id, account_id: accountId, status: { in: [...OPEN_STATUSES] },
      // Write only if the stored reply version is still the one the caller read.
      ...(typeof cond.ifVersion === 'number' ? { answer: { path: ['pending_v'], equals: cond.ifVersion } } : {}),
      // No reply version stored yet: write only if the answer is still exactly what the caller read.
      ...(cond.ifVersion == null && cond.ifAnswer !== undefined ? { answer: { equals: cond.ifAnswer === null ? Prisma.DbNull : (cond.ifAnswer as Prisma.InputJsonValue) } } : {}),
    },
    data: {
      question: question as unknown as Prisma.InputJsonValue,
      ...(answer === undefined ? {} : { answer: answer === null ? Prisma.DbNull : (answer as Prisma.InputJsonValue) }),
    },
  })
  return r.count > 0
}

export async function listOpen(accountId: string, opts: { leadId?: string; limit?: number } = {}): Promise<DecisionRow[]> {
  return prisma.leadAgentDecision.findMany({
    where: { account_id: accountId, status: { in: [...OPEN_STATUSES] }, ...(opts.leadId ? { lead_id: opts.leadId } : {}) },
    orderBy: [{ urgent: 'desc' }, { created_at: 'desc' }],
    take: opts.limit ?? 50,
  })
}

/** Appends a message id to reply_ref as { telegram: { "<recipientKey>": ["<id>", …] } } in ONE statement. */
export async function appendReplyRef(accountId: string, id: string, channel: 'telegram' | 'whatsapp', recipientKey: string, messageId: string): Promise<void> {
  if (!isUuid(id)) return
  await prisma.$executeRaw(Prisma.sql`
    UPDATE lead_agent_decisions
    SET reply_ref = jsonb_set(
      jsonb_set(coalesce(reply_ref, '{}'::jsonb), ARRAY[${channel}::text], coalesce(reply_ref -> ${channel}::text, '{}'::jsonb), true),
      ARRAY[${channel}::text, ${recipientKey}::text],
      coalesce(reply_ref #> ARRAY[${channel}::text, ${recipientKey}::text], '[]'::jsonb) || to_jsonb(${messageId}::text),
      true)
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid
  `)
}

/** The open decision a reply to this message refers to; null when none or when it is ambiguous. */
export async function findOpenByMessage(accountId: string, channel: 'telegram' | 'whatsapp', recipientKey: string, messageId: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id::text AS id FROM lead_agent_decisions
    WHERE account_id = ${accountId}::uuid
      AND status IN ('pending', 'snoozed')
      AND (reply_ref #> ARRAY[${channel}::text, ${recipientKey}::text]) @> to_jsonb(${messageId}::text)
    LIMIT 2
  `)
  return rows.length === 1 ? rows[0].id : null
}

/** Names of people by user id, first word only. */
export async function firstNames(accountId: string, userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  // Ids come from the database (decided_by), never from a request.
  const ids = [...new Set(userIds.filter((x) => typeof x === 'string' && x.length > 0))]
  if (ids.length === 0) return out
  const rows = await prisma.profile.findMany({ where: { account_id: accountId, user_id: { in: ids } }, select: { user_id: true, full_name: true } })
  for (const r of rows) {
    const first = (r.full_name ?? '').trim().split(/\s+/)[0]
    out.set(r.user_id, first || 'Someone')
  }
  return out
}

export type { DecisionLevel }

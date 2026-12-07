/**
 * Raising a decision: the one place a question is stored, stamped with its
 * clocks, and (when urgent) sent at once. Non-urgent questions are stored
 * only; the per-minute sweep batches and sends them.
 *
 * The clocks are plain "now + N minutes", so no business-zone formatting is
 * involved. No next/server imports.
 */
import { cleanLine } from './text'
import type { DecisionKind, DecisionOption } from './contract'
import type { DecisionSettings } from './settings'
import { buildAsk, withSnooze } from './ask'
import { deliverAsks } from './delivery'
import { findOpenFor, insertDecision, wasAnsweredByPerson, type DecisionRow, type StoredQuestion } from './store'
import { recommendAssignees } from './recommend'

export const MAX_AGENT_OPTIONS = 6

export function clocks(settings: Pick<DecisionSettings, 'escalateAfterMinutes' | 'defaultAfterMinutes'>, from: Date) {
  return {
    escalateAt: new Date(from.getTime() + settings.escalateAfterMinutes * 60_000),
    defaultAt: new Date(from.getTime() + settings.defaultAfterMinutes * 60_000),
  }
}

export interface RaiseArgs {
  accountId: string
  kind: DecisionKind
  urgent: boolean
  leadId: string | null
  conversationId: string | null
  contactId: string | null
  question: StoredQuestion
  recommendation?: Record<string, unknown> | null
  dedupeKey: string
  settings: Pick<DecisionSettings, 'escalateAfterMinutes' | 'defaultAfterMinutes'>
  now: Date
}

/** Stores a decision. null = one is already open for this lead and kind, or this key was used before. Urgent ones are sent at once. */
export async function raiseDecision(a: RaiseArgs): Promise<DecisionRow | null> {
  if (a.leadId && (await findOpenFor(a.accountId, a.leadId, a.kind))) return null
  const t = a.urgent ? clocks(a.settings, a.now) : { escalateAt: null, defaultAt: null }
  const row = await insertDecision({
    accountId: a.accountId, kind: a.kind, urgent: a.urgent, leadId: a.leadId, conversationId: a.conversationId, contactId: a.contactId,
    question: a.question, recommendation: a.recommendation ?? null, dedupeKey: a.dedupeKey,
    escalateAt: t.escalateAt, defaultAt: t.defaultAt, notifiedAt: a.urgent ? a.now : null,
  })
  if (row && a.urgent) await deliverAsks(a.accountId, [buildAsk(row)], 'owner')
  return row
}

export type AssignAskResult = 'asked' | 'open' | 'owner_pool' | 'skipped'

/** The router is unsure who should take this lead: ask the owner, once per lead (and once per day while unanswered). */
export async function raiseAssign(args: {
  accountId: string
  lead: { id: string; title: string; source: string; contact_id: string | null }
  customerName: string | null
  conversationId: string | null
  why: string
  dayKey: string
  settings: DecisionSettings
  now: Date
}): Promise<AssignAskResult> {
  const { accountId, lead } = args
  // The owner already said what to do with this lead: that stands (the default does not count as an answer).
  if (await wasAnsweredByPerson(accountId, lead.id, 'assign')) return 'owner_pool'
  if (await findOpenFor(accountId, lead.id, 'assign')) return 'open'
  const rec = await recommendAssignees(accountId, lead.source, args.now, MAX_AGENT_OPTIONS)
  if (rec.ranked.length === 0) return 'skipped'
  const who = args.customerName ?? cleanLine(lead.title, 40)
  const top = rec.ranked[0]
  const question: StoredQuestion = {
    headline: `Who should take ${who}?`,
    fields: [
      { label: 'Lead', value: cleanLine(who, 60) },
      { label: 'Source', value: cleanLine(lead.source, 30) },
      { label: 'Why asking', value: cleanLine(args.why, 140) },
    ],
    options: withSnooze(rec.options),
  }
  const row = await raiseDecision({
    accountId, kind: 'assign', urgent: true, leadId: lead.id, conversationId: args.conversationId, contactId: lead.contact_id,
    question, recommendation: top.available ? { user_id: top.userId, why: top.why ?? null } : null,
    dedupeKey: `assign:${lead.id}:${args.dayKey}`, settings: args.settings, now: args.now,
  })
  return row ? 'asked' : 'open'
}

/** A customer is waiting with a question the knowledge base cannot answer: ask the owner what to do. */
export async function raiseUnknownAnswer(args: {
  accountId: string
  lead: { id: string; contact_id: string | null }
  customerName: string | null
  channelLabel: string
  conversationId: string | null
  customerQuestion: string
  /** When the customer wrote it: one question per message. */
  askedAt: Date
  settings: DecisionSettings
  now: Date
}): Promise<'asked' | 'open'> {
  const { accountId, lead } = args
  const options: DecisionOption[] = withSnooze([
    { key: 'reply_now', label: 'Reply now' },
    { key: 'assign_someone', label: 'Assign to someone' },
    { key: 'not_now', label: 'Not now' },
  ])
  const q = cleanLine(args.customerQuestion, 300)
  const question: StoredQuestion = {
    headline: `${args.customerName ?? 'A customer'} asked something the AI cannot answer`,
    fields: [
      { label: 'Customer', value: args.customerName ?? 'A customer' },
      { label: 'Channel', value: args.channelLabel },
      { label: 'Why asking', value: 'The Knowledge Base has no good answer for this.' },
    ],
    options,
    customer_question: q,
  }
  const row = await raiseDecision({
    accountId, kind: 'unknown_answer', urgent: true, leadId: lead.id, conversationId: args.conversationId, contactId: lead.contact_id,
    question, dedupeKey: `unknown:${lead.id}:${args.askedAt.getTime()}`, settings: args.settings, now: args.now,
  })
  return row ? 'asked' : 'open'
}

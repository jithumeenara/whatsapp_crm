/**
 * Raising a decision: the one place a question is stored, stamped with its
 * clocks, and (when urgent) sent at once. Non-urgent questions are stored
 * only; the per-minute sweep batches and sends them.
 *
 * The clocks are plain "now + N minutes", so no business-zone formatting is
 * involved. No next/server imports.
 */
import { prisma } from '@/lib/db'
import { cleanLine } from './text'
import type { DecisionKind, DecisionOption } from './contract'
import type { DecisionSettings } from './settings'
import { buildAsk, withSnooze } from './ask'
import { deliverAsks } from './delivery'
import { findOpenFor, getDecision, insertDecision, wasAnsweredByPerson, type DecisionRow, type StoredQuestion } from './store'
import { recommendAssignees } from './recommend'
import { decideIfLearned } from './learn'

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

/**
 * Stores a decision. null = one is already open for this lead and kind, or this key was used before. Urgent ones are
 * sent at once; their clocks (escalate, default) start only when somebody was actually reached. A question nobody could
 * be reached about stays open and unstamped, so the sweep tries again every minute and the screens still show it.
 */
export async function raiseDecisionCounted(a: RaiseArgs): Promise<{ row: DecisionRow | null; delivered: number; decided?: boolean }> {
  if (a.leadId && (await findOpenFor(a.accountId, a.leadId, a.kind))) return { row: null, delivered: 0 }
  const row = await insertDecision({
    accountId: a.accountId, kind: a.kind, urgent: a.urgent, leadId: a.leadId, conversationId: a.conversationId, contactId: a.contactId,
    question: a.question, recommendation: a.recommendation ?? null, dedupeKey: a.dedupeKey,
  })
  // The agent was allowed to decide this kind itself (learn.ts): answered with its own suggestion, the owners told.
  if (row && (await decideIfLearned(row, a.now))) return { row: (await getDecision(a.accountId, row.id)) ?? row, delivered: 0, decided: true }
  if (!row || !a.urgent) return { row, delivered: 0 }
  // A person may have answered it in the app in the meantime: only an open question is sent.
  const live = await getDecision(a.accountId, row.id)
  if (live && live.status !== 'pending') return { row: live, delivered: 0 }
  const delivered = await deliverAsks(a.accountId, [buildAsk(row)], 'owner')
  if (delivered > 0) {
    const t = clocks(a.settings, a.now)
    await prisma.leadAgentDecision.updateMany({
      where: { id: row.id, account_id: a.accountId, status: 'pending', notified_at: null },
      data: { notified_at: a.now, escalate_at: t.escalateAt, default_at: t.defaultAt },
    })
    return { row: { ...row, notified_at: a.now, escalate_at: t.escalateAt, default_at: t.defaultAt } as DecisionRow, delivered }
  }
  return { row, delivered }
}

export async function raiseDecision(a: RaiseArgs): Promise<DecisionRow | null> {
  return (await raiseDecisionCounted(a)).row
}

/** More urgent "who should take it" questions than this in an hour are sent together, in the next group message. */
export const MAX_URGENT_ASSIGN_PER_HOUR = 5

export type AssignAskResult = 'asked' | 'open' | 'owner_pool' | 'skipped' | 'decided'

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
  // A burst of leads must not become a burst of messages: past the cap, the rest wait for the grouped message.
  const recent = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, kind: 'assign', urgent: true, created_at: { gte: new Date(args.now.getTime() - 3_600_000) } },
  })
  const { row, decided } = await raiseDecisionCounted({
    accountId, kind: 'assign', urgent: recent < MAX_URGENT_ASSIGN_PER_HOUR, leadId: lead.id, conversationId: args.conversationId, contactId: lead.contact_id,
    question, recommendation: top.available ? { user_id: top.userId, why: top.why ?? null } : null,
    dedupeKey: `assign:${lead.id}:${args.dayKey}`, settings: args.settings, now: args.now,
  })
  if (row && decided) return 'decided'
  return row ? 'asked' : 'open'
}

/** "Move this lead?" questions per workspace in 24 hours: a nudge, never a flood. */
export const MAX_STUCK_ASKS_PER_DAY = 3
/** After a person answered about a lead, it is not asked about again for this long. */
export const STUCK_ANSWER_HOLDS_MS = 7 * 24 * 3_600_000

export type StuckAskResult = 'asked' | 'queued' | 'open' | 'capped' | 'skipped'

/**
 * Step 5: a good lead's owner has left the customer waiting for hours. Ask the owner whether to move it to someone
 * else (never back to the same person, never to the pool), or leave it with its owner (a follow-up for them), or
 * later. Nothing is sent to the customer by this question.
 */
export async function raiseStuckLead(args: {
  accountId: string
  lead: { id: string; contact_id: string | null; source: string }
  ownerId: string
  ownerName: string
  customerName: string
  waitingHours: number
  score: number
  conversationId: string | null
  dayKey: string
  settings: DecisionSettings
  now: Date
}): Promise<StuckAskResult> {
  const { accountId, lead } = args
  if (await findOpenFor(accountId, lead.id, 'stuck_lead')) return 'open'
  // A person already said what to do with this lead this week: that stands (the no-answer default does not count; the AI deciding it, when allowed, does).
  const decided = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, lead_id: lead.id, kind: 'stuck_lead', status: 'answered', decided_via: { in: ['telegram', 'whatsapp', 'app', 'auto'] }, decided_at: { gte: new Date(args.now.getTime() - STUCK_ANSWER_HOLDS_MS) } },
  })
  if (decided > 0) return 'open'
  const recent = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, kind: 'stuck_lead', created_at: { gte: new Date(args.now.getTime() - 24 * 3_600_000) } },
  })
  if (recent >= MAX_STUCK_ASKS_PER_DAY) {
    // Already asked about this one today (answered or not): that stands until tomorrow.
    return (await prisma.leadAgentDecision.count({ where: { account_id: accountId, dedupe_key: `stuck:${lead.id}:${args.dayKey}` } })) > 0 ? 'open' : 'capped'
  }
  const rec = await recommendAssignees(accountId, lead.source, args.now, MAX_AGENT_OPTIONS + 1)
  const ownerKey = `agent:${args.ownerId}`
  const others = rec.options.filter((o) => o.key !== 'pool' && o.key !== ownerKey)
  if (others.length === 0) return 'skipped'
  const top = rec.ranked.find((r) => r.userId !== args.ownerId && r.available)
  const owner = cleanLine(args.ownerName, 20) || 'the owner'
  const question: StoredQuestion = {
    headline: `${cleanLine(args.customerName, 40)} has waited ${args.waitingHours} h for ${owner}: move this lead?`,
    fields: [
      { label: 'Lead', value: cleanLine(args.customerName, 60) },
      { label: 'With', value: owner },
      { label: 'Waiting', value: `${args.waitingHours} h without a reply` },
      { label: 'Score', value: String(Math.round(args.score)) },
    ],
    options: withSnooze([
      ...others.slice(0, MAX_AGENT_OPTIONS).map((o) => ({ ...o, recommended: top ? o.key === `agent:${top.userId}` : false })),
      // A button holds about 20 characters: a long name would be cut mid-word.
      { key: 'not_now', label: `Leave with ${owner}`.length <= 20 ? `Leave with ${owner}` : 'Leave as it is' },
    ]),
  }
  const { row, delivered, decided: autoDecided } = await raiseDecisionCounted({
    accountId, kind: 'stuck_lead', urgent: true, leadId: lead.id, conversationId: args.conversationId, contactId: lead.contact_id,
    // owner_id: whose lead it was when asked, so the question closes itself if the lead changes hands.
    question, recommendation: { ...(top ? { user_id: top.userId, why: top.why ?? null } : {}), owner_id: args.ownerId },
    dedupeKey: `stuck:${lead.id}:${args.dayKey}`, settings: args.settings, now: args.now,
  })
  if (!row) return 'open'
  return delivered > 0 || autoDecided ? 'asked' : 'queued'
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
}): Promise<'asked' | 'queued' | 'open'> {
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
  const { row, delivered } = await raiseDecisionCounted({
    accountId, kind: 'unknown_answer', urgent: true, leadId: lead.id, conversationId: args.conversationId, contactId: lead.contact_id,
    question, dedupeKey: `unknown:${lead.id}:${args.askedAt.getTime()}`, settings: args.settings, now: args.now,
  })
  // 'queued': stored and shown in the app, but nobody was reached yet, so the plain "customer is waiting" alert must still go.
  if (!row) return 'open'
  return delivered > 0 ? 'asked' : 'queued'
}

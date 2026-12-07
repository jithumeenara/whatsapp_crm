/**
 * A stored decision as the DecisionAsk the channel adapters render, and the
 * people an ask goes to. The options an adapter shows are exactly the stored
 * question.options (agent picks are matched by their position there), so
 * what is on screen and what a button means can never drift apart.
 */
import { prisma } from '@/lib/db'
import { hasMinRole, isAccountRole, type AccountRole } from '@/lib/auth/roles'
import type { DecisionAsk, DecisionLevel, DecisionOption } from './contract'
import { answerOf, getDecision, questionOf, type DecisionRow } from './store'

/** A batch message carries at most this many questions. */
export const MAX_BATCH = 5

export const SNOOZE_OPTIONS: DecisionOption[] = [
  { key: 'snooze_30', label: 'Snooze 30 min' },
  { key: 'snooze_60', label: 'Snooze 1 hour' },
]

/** The options to store with a new question: its own, then the two snooze buttons every ask carries. */
export function withSnooze(options: DecisionOption[]): DecisionOption[] {
  return [...options.filter((o) => o.key !== 'snooze_30' && o.key !== 'snooze_60'), ...SNOOZE_OPTIONS]
}

export function buildAsk(row: DecisionRow): DecisionAsk {
  const q = questionOf(row)
  const pending = answerOf(row).pending_reply
  const version = answerOf(row).pending_v
  return {
    decisionId: row.id,
    accountId: row.account_id,
    kind: row.kind as DecisionAsk['kind'],
    urgent: row.urgent,
    level: row.level === 'supervisor' ? 'supervisor' : 'owner',
    headline: q.headline,
    fields: q.fields,
    options: q.options,
    leadId: row.lead_id,
    conversationId: row.conversation_id,
    ...(q.customer_question ? { customerQuestion: q.customer_question } : {}),
    ...(typeof pending === 'string' && pending ? { pendingReply: pending } : {}),
    ...(typeof version === 'number' && version > 0 ? { pendingVersion: version } : {}),
  }
}

/** The ask for a decision of this account, for an adapter that has only the id. */
export async function loadAsk(accountId: string, decisionId: string): Promise<DecisionAsk | null> {
  const row = await getDecision(accountId, decisionId)
  return row ? buildAsk(row) : null
}

/** Who may answer at this level: owners and admins always; supervisors once the ask has been escalated. */
export function roleMayAnswer(role: AccountRole | string | null | undefined, level: DecisionLevel | string): boolean {
  if (!isAccountRole(role)) return false
  if (hasMinRole(role, 'admin')) return true
  return role === 'supervisor' && level === 'supervisor'
}

export interface PersonRef { userId: string; firstName: string; role: AccountRole }

/** The members of THIS workspace who may be asked at a level (owners/admins; supervisors for the escalated ask). */
export async function peopleFor(accountId: string, level: DecisionLevel): Promise<PersonRef[]> {
  const rows = await prisma.profile.findMany({
    where: { account_id: accountId, account_role: { in: level === 'supervisor' ? ['supervisor'] : ['owner', 'admin'] } },
    select: { user_id: true, full_name: true, account_role: true },
  })
  return rows
    .filter((r) => isAccountRole(r.account_role))
    .map((r) => ({ userId: r.user_id, firstName: (r.full_name ?? '').trim().split(/\s+/)[0] || 'Someone', role: r.account_role as AccountRole }))
}

/** A user's role in this workspace, or null (a removed member sits in a holding account, so is null here). */
export async function roleOf(accountId: string, userId: string): Promise<AccountRole | null> {
  const p = await prisma.profile.findFirst({ where: { account_id: accountId, user_id: userId }, select: { account_role: true } })
  return p && isAccountRole(p.account_role) ? p.account_role : null
}

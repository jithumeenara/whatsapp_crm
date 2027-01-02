/**
 * The per-minute sweep behind "ask the owner when stuck" (started from
 * server.ts, loaded on demand — no next/server in anything reachable from
 * here).
 *
 * For every workspace with an open question it, in this order:
 *  1. drops questions that are no longer needed (lead assigned/won/lost, chat
 *     now a lead) and everything when the feature was switched off;
 *  2. re-asks questions whose snooze is over;
 *  3. sends questions that have not been sent: urgent ones at once, the
 *     others as ONE batch of at most five every batch_minutes, inside the
 *     team's working hours;
 *  4. escalates a question nobody answered to the supervisors;
 *  5. applies the SAFE default when time runs out: not a lead / leave in the
 *     pool / a follow-up for the owner — never a message to the customer.
 *
 * Every state change is a conditional update on status, so a second server
 * or a double sweep cannot act twice. All clocks are "now + N minutes";
 * team hours are read in the business zone by teamHoursNow.
 */
import { prisma } from '@/lib/db'
import { withJobAudit } from '@/lib/audit/actors'
import { teamHoursNow } from '@/lib/ai/team-hours'
import { normalizeMode } from '../modes'
import { getAgentSettings } from '../store'
import { buildAsk, MAX_BATCH, peopleFor } from './ask'
import { ACTIVE_MINUTES, calledSince } from './big-call'
import { alertsEnabledFor } from './alerts-gate'
import { deliverAsks, markDecided } from './delivery'
import { callFollowUp, createOwnerFollowUp, leadNote } from './followup'
import { clocks } from './raise'
import { isAutoGroup, settleOffer } from './learn'
import { readDecisionSettings, type DecisionSettings } from './settings'
import { cancelDecision, claimDefaulted, OPEN_STATUSES, reopenDefaulted, type DecisionRow } from './store'

export const ACCOUNTS_PER_RUN = 50
/** A default that is this much overdue means the server was down: the question expires instead. */
export const STALE_DEFAULT_MS = 24 * 3_600_000
/** A question that could never be sent (alerts off, team closed) is dropped after this. */
export const UNSENT_EXPIRES_MS = 7 * 24 * 3_600_000

export interface SweepResult {
  accounts: number
  actions: number
}

export async function sweepDecisions(now: Date = new Date()): Promise<SweepResult> {
  return withJobAudit('lead-agent-decisions', () => run(now), (r) => r.actions)
}

async function run(now: Date): Promise<SweepResult> {
  const out: SweepResult = { accounts: 0, actions: 0 }
  const rows = await prisma.leadAgentDecision.findMany({
    where: { status: { in: [...OPEN_STATUSES] } },
    distinct: ['account_id'],
    select: { account_id: true },
    take: ACCOUNTS_PER_RUN,
  })
  for (const { account_id } of rows) {
    try {
      out.actions += await sweepAccountDecisions(account_id, now)
      out.accounts++
    } catch (err) {
      console.error(`[lead-decisions] ${account_id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return out
}

/** Why a question no longer needs an answer, or null. */
export async function staleReason(accountId: string, rows: DecisionRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const leadIds = [...new Set(rows.map((r) => r.lead_id).filter((x): x is string => !!x))]
  const contactIds = [...new Set(rows.filter((r) => r.kind === 'make_lead').map((r) => r.contact_id).filter((x): x is string => !!x))]
  const [leads, contactLeads] = await Promise.all([
    leadIds.length ? prisma.lead.findMany({ where: { account_id: accountId, id: { in: leadIds } }, select: { id: true, assigned_to: true, status: true, converted_at: true, lost_at: true } }) : [],
    contactIds.length ? prisma.lead.findMany({ where: { account_id: accountId, contact_id: { in: contactIds } }, select: { contact_id: true } }) : [],
  ])
  const byId = new Map(leads.map((l) => [l.id, l]))
  const hasLead = new Set(contactLeads.map((l) => l.contact_id))
  for (const r of rows) {
    // "Shall I decide these myself?" is about no lead; "I decided this" without a lead has nothing to go stale.
    if (r.kind === 'auto_rule' || (r.kind === 'auto_done' && !r.lead_id)) continue
    if (r.kind === 'make_lead') {
      if (r.contact_id && hasLead.has(r.contact_id)) out.set(r.id, 'This chat already became a lead.')
      continue
    }
    if (r.kind === 'merge_contact') {
      const rec = (r.recommendation ?? {}) as { keep_id?: unknown; merge_id?: unknown }
      const ids = [rec.keep_id, rec.merge_id].filter((x): x is string => typeof x === 'string')
      const live = ids.length === 2
        ? await prisma.contact.count({ where: { account_id: accountId, id: { in: ids }, merged_into_contact_id: null, archived_at: null } })
        : 0
      if (live < 2) out.set(r.id, 'One of the two contacts was already merged or removed.')
      continue
    }
    if ((r.kind === 'unknown_answer' || r.kind === 'stuck_lead') && r.conversation_id) {
      // A person already wrote in that chat after the question was asked: it was answered there.
      const answered = await prisma.message.findFirst({
        where: { conversation_id: r.conversation_id, sender_type: { in: ['agent', 'bot'] }, status: { not: 'failed' }, deleted_at: null, created_at: { gt: r.created_at } },
        select: { id: true },
      })
      if (answered) { out.set(r.id, 'The team already replied in that chat.'); continue }
    }
    if (r.kind === 'big_lead' && r.lead_id) {
      const called = await calledSince(accountId, [{ id: r.lead_id, contactId: r.contact_id }], r.created_at)
      if (called.size > 0) { out.set(r.id, 'Someone already called this customer.'); continue }
    }
    const l = r.lead_id ? byId.get(r.lead_id) : undefined
    if (!l) out.set(r.id, 'The lead is gone.')
    else if (l.converted_at || l.lost_at || l.status === 'closed') out.set(r.id, 'The lead is already won or lost.')
    else if (r.kind === 'assign' && l.assigned_to) out.set(r.id, 'The lead already has an owner.')
    else if (r.kind === 'stuck_lead') {
      const was = (r.recommendation as { owner_id?: unknown } | null)?.owner_id
      if (typeof was === 'string' && l.assigned_to !== was) out.set(r.id, 'The lead changed hands.')
    } else if (r.kind === 'big_lead') {
      const was = (r.recommendation as { owner_id?: unknown } | null)?.owner_id
      if (typeof was === 'string' ? l.assigned_to !== was : !!l.assigned_to) out.set(r.id, 'The lead changed hands.')
    }
  }
  return out
}

const DEFAULT_TEXT: Record<string, string> = {
  make_lead: 'No answer — I did not make it a lead',
  assign: 'No answer — I left it in the pool',
  unknown_answer: 'No answer — I set a follow-up for the lead owner',
  stuck_lead: 'No answer — I left it with its owner',
  merge_contact: 'No answer — nothing was merged',
  big_lead: 'No answer — I set a call follow-up for the lead owner (a note if nobody owns it)',
  auto_rule: 'No answer — I keep asking you',
  auto_done: 'No answer — it stays as I decided',
}

/** Nobody answered "call now?": the lead's owner gets the call follow-up; a lead nobody owns gets a note. */
async function bigLeadDefault(accountId: string, row: DecisionRow, now: Date): Promise<void> {
  const lead = row.lead_id ? await prisma.lead.findFirst({ where: { id: row.lead_id, account_id: accountId }, select: { assigned_to: true } }) : null
  if (lead?.assigned_to) await callFollowUp(accountId, row, lead.assigned_to, now, 'This customer was writing to you as one of your biggest leads, and nobody answered when the Lead AI agent asked who should call.')
  else await leadNote(accountId, row, 'Big lead: nobody called', 'The Lead AI agent asked who should call this big lead while they were writing, and nobody answered.')
}

export async function applyDefault(accountId: string, row: DecisionRow, now: Date): Promise<boolean> {
  const line = row.dedupe_key.startsWith('sample:') ? 'Sample question closed' : (DEFAULT_TEXT[row.kind] ?? 'No answer — the safe default was applied')
  if (!(await claimDefaulted(accountId, row.id, line, now))) return false
  try {
    if (row.kind === 'unknown_answer') await createOwnerFollowUp(accountId, row, now)
    else if (row.kind === 'assign') await leadNote(accountId, row, 'Left in the pool', 'Nobody answered when the Lead AI agent asked who should take this lead, so it stays in the pool.')
    else if (row.kind === 'stuck_lead') await leadNote(accountId, row, 'Left with its owner', 'Nobody answered when the Lead AI agent asked whether to move this waiting lead, so it stays with its owner.')
    else if (row.kind === 'big_lead') await bigLeadDefault(accountId, row, now)
    else if (row.kind === 'auto_rule') {
      const grp = (row.recommendation as { grp?: unknown } | null)?.grp
      if (isAutoGroup(grp)) await settleOffer(accountId, grp, false, null, now)
    }
  } catch (err) {
    console.error('[lead-decisions] default follow-up failed, will try again:', err instanceof Error ? err.message : err)
    // The default is not done until its follow-up exists: back to open, tried again next minute.
    await reopenDefaulted(accountId, row.id)
    return false
  }
  await markDecided(accountId, row.id, line)
  return true
}

export async function sweepAccountDecisions(accountId: string, now: Date): Promise<number> {
  let actions = 0
  const [settings, agent] = await Promise.all([readDecisionSettings(accountId), getAgentSettings(accountId)])
  const mode = normalizeMode(agent.mode)
  let open = await prisma.leadAgentDecision.findMany({
    where: { account_id: accountId, status: { in: [...OPEN_STATUSES] } },
    orderBy: { created_at: 'asc' },
    take: 200,
  })
  if (open.length === 0) return 0

  // 1. Switched off, or no longer needed.
  const switchedOff = !settings.enabled || mode === 'off'
  const stale = switchedOff ? new Map<string, string>() : await staleReason(accountId, open)
  for (const r of open) {
    const why = switchedOff ? 'Decisions when stuck was switched off.' : stale.get(r.id)
    if (why && (await cancelDecision(accountId, r.id, 'cancelled', why, now))) {
      actions++
      await markDecided(accountId, r.id, why)
    }
  }
  open = open.filter((r) => !switchedOff && !stale.has(r.id))
  if (open.length === 0) return actions

  const alertsOn = await alertsEnabledFor(accountId)

  // 2. Snooze over: back to pending, and sent again.
  const reask: DecisionRow[] = []
  for (const r of open) {
    if (r.status !== 'snoozed' || !r.snooze_until || r.snooze_until > now) continue
    const res = await prisma.leadAgentDecision.updateMany({
      where: { id: r.id, account_id: accountId, status: 'snoozed' },
      // A non-urgent question is sent again like a new one, so its clocks start again too (old ones would escalate and default it at once).
      data: { status: 'pending', snooze_until: null, ...(r.urgent ? {} : { notified_at: null, escalate_at: null, default_at: null }) },
    })
    if (res.count === 0) continue
    actions++
    const fresh = { ...r, status: 'pending', snooze_until: null, ...(r.urgent ? {} : { notified_at: null, escalate_at: null, default_at: null }) } as DecisionRow
    open = open.map((x) => (x.id === r.id ? fresh : x))
    if (r.urgent) reask.push(fresh)
  }
  if (reask.length > 0 && alertsOn) {
    // Each goes to the people it was last asked of (an escalated question stays with the supervisors).
    for (const level of ['owner', 'supervisor'] as const) {
      const group = reask.filter((r) => (r.level === 'supervisor' ? 'supervisor' : 'owner') === level)
      if (group.length > 0) await deliverAsks(accountId, group.map(buildAsk), level)
    }
  }

  // 3. Questions not yet sent.
  actions += await sendUnsent(accountId, open, settings, alertsOn, now)

  // 4. Escalate: all of this round's go to supervisors in one message (the adapters cut it into groups of five).
  const escalated: DecisionRow[] = []
  for (const r of open) {
    if (r.status !== 'pending' || r.level !== 'owner' || !r.notified_at || !r.escalate_at || r.escalate_at > now) continue
    // Whether the agent may decide alone is for owners and admins only: never passed to supervisors.
    if (r.kind === 'auto_rule' || r.kind === 'auto_done') continue
    const res = await prisma.leadAgentDecision.updateMany({
      where: { id: r.id, account_id: accountId, status: 'pending', level: 'owner' },
      data: { level: 'supervisor' },
    })
    if (res.count === 0) continue
    actions++
    escalated.push({ ...r, level: 'supervisor' } as DecisionRow)
  }
  // No supervisors: nobody to escalate to, the default still comes.
  if (escalated.length > 0 && alertsOn && (await peopleFor(accountId, 'supervisor')).length > 0) {
    await deliverAsks(accountId, escalated.map(buildAsk), 'supervisor')
  }

  // 5. Time ran out.
  for (const r of open) {
    if (r.status !== 'pending' || !r.notified_at || !r.default_at || r.default_at > now) continue
    if (now.getTime() - r.default_at.getTime() > STALE_DEFAULT_MS) {
      if (await cancelDecision(accountId, r.id, 'expired', 'The question went unanswered for too long and expired.', now)) {
        actions++
        await markDecided(accountId, r.id, 'This question expired')
      }
      continue
    }
    if (await applyDefault(accountId, r, now)) actions++
  }
  return actions
}

/** Urgent questions that were never sent go out; the others go as one batch when the team is working. */
async function sendUnsent(accountId: string, open: DecisionRow[], settings: DecisionSettings, alertsOn: boolean, now: Date): Promise<number> {
  let n = 0
  const unsent = open.filter((r) => r.status === 'pending' && !r.notified_at)
  if (unsent.length === 0) return 0
  const stamp = async (rows: DecisionRow[], batch: boolean) => {
    for (const r of rows) {
      const t = clocks(settings, now)
      await prisma.leadAgentDecision.updateMany({
        where: { id: r.id, account_id: accountId, status: 'pending', notified_at: null },
        data: { notified_at: now, ...(batch ? { batch_sent_at: now } : {}), escalate_at: r.escalate_at ?? t.escalateAt, default_at: r.default_at ?? t.defaultAt },
      })
    }
  }

  // Questions that could never be sent (alerts off, nobody in hours) do not pile up forever.
  for (const r of unsent) {
    // "Writing now" is only true for a short while: a big-lead question nobody could be reached for expires with it.
    const life = r.kind === 'big_lead' ? ACTIVE_MINUTES * 60_000 : UNSENT_EXPIRES_MS
    if (now.getTime() - r.created_at.getTime() > life && (await cancelDecision(accountId, r.id, 'expired', 'The question could not be sent in time and expired.', now))) n++
  }
  const live = unsent.filter((r) => now.getTime() - r.created_at.getTime() <= (r.kind === 'big_lead' ? ACTIVE_MINUTES * 60_000 : UNSENT_EXPIRES_MS))

  const urgent = live.filter((r) => r.urgent)
  if (urgent.length > 0) {
    // The clocks start only when somebody was actually reached; otherwise it is tried again next minute.
    const reached = alertsOn ? await deliverAsks(accountId, urgent.map(buildAsk), 'owner') : 0
    if (reached > 0) {
      await stamp(urgent, false)
      n += urgent.length
    }
  }

  const quiet = live.filter((r) => !r.urgent)
  if (quiet.length > 0 && alertsOn && (await teamHoursNow(accountId, now)).open) {
    // One batch per batch_minutes (0 = each at once).
    let due = true
    if (settings.batchMinutes > 0) {
      const last = await prisma.leadAgentDecision.findFirst({
        where: { account_id: accountId, batch_sent_at: { not: null } },
        orderBy: { batch_sent_at: 'desc' },
        select: { batch_sent_at: true },
      })
      due = !last?.batch_sent_at || now.getTime() - last.batch_sent_at.getTime() >= settings.batchMinutes * 60_000
    }
    if (due) {
      const group = quiet.slice(0, MAX_BATCH)
      if ((await deliverAsks(accountId, group.map(buildAsk), 'owner')) > 0) {
        await stamp(group, true)
        n += group.length
      }
    }
  }
  return n
}

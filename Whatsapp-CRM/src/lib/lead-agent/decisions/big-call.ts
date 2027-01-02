/**
 * 1b extra (4): a big lead is writing right now and nobody has called them today — ask the owner "call now?".
 *
 * Owner choice 2026-12-29:
 *  - big = Lead AI score 70+ AND an open Pipeline deal in the top 10% of this business's own deals (last 90
 *    days, at least 10 deals in that currency). A business with no such deals: score 85+ alone. No setting.
 *  - when = the customer wrote in the last hour, nobody logged a call to them today (business day), team hours.
 *    Once per lead per day, at most MAX_BIG_ASKS_PER_DAY a day per workspace, sent at once (urgent).
 *  - buttons = "Ask <owner> to call" / "I'll call" / Later (snooze). No owner: the people who could take it.
 *    Nothing is ever sent to the customer. No answer: a "call them" follow-up for the owner.
 *
 * pickBigLeads is pure; the loaders are account-scoped. No next/server imports (Lead AI sweep).
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { firstNameOf, formatMoney, type AtRiskRow, type Money } from '../at-risk'
import type { DecisionOption } from './contract'
import type { DecisionSettings } from './settings'
import { withSnooze } from './ask'
import { raiseDecisionCounted } from './raise'
import { recommendAssignees } from './recommend'
import { cleanLine } from './text'

export const BIG_SCORE = 70
/** Without enough deals to compare against, only a very high score counts. */
export const BIG_SCORE_NO_DEALS = 85
export const MIN_DEALS = 10
export const DEAL_DAYS = 90
/** "Active now": the customer's newest message is at most this old. */
export const ACTIVE_MINUTES = 60
export const MAX_BIG_ASKS_PER_DAY = 3
const MINUTE = 60_000

export interface BigLead {
  id: string
  name: string
  points: number
  /** The biggest open deal that made it big; null when the score alone did (no deals to compare with). */
  deal: Money | null
  minutesAgo: number
  assignedTo: string | null
  contactId: string | null
  conversationId: string | null
  source: string
}

/** The top-10% line per currency (upper case), from this business's own deals. */
export type DealLines = Map<string, number>

export function pickBigLeads(rows: AtRiskRow[], lines: DealLines, now: Date, fallbackCurrency = 'INR'): BigLead[] {
  const out: BigLead[] = []
  for (const r of rows) {
    const c = r.last_customer_at?.getTime() ?? null
    if (c === null || now.getTime() - c > ACTIVE_MINUTES * MINUTE || c > now.getTime() + MINUTE) continue
    const points = typeof r.score_points === 'number' ? r.score_points : null
    if (points === null) continue
    let deal: Money | null = null
    if (lines.size > 0) {
      if (points < BIG_SCORE) continue
      for (const d of Array.isArray(r.deals) ? r.deals : []) {
        const amount = Number(d?.value)
        if (!Number.isFinite(amount) || amount <= 0) continue
        const currency = cleanLine(d.currency ?? '', 8).toUpperCase() || fallbackCurrency
        const line = lines.get(currency)
        if (line === undefined || amount < line) continue
        if (!deal || (deal.currency === currency && amount > deal.amount)) deal = { currency, amount }
      }
      if (!deal) continue
    } else if (points < BIG_SCORE_NO_DEALS) continue
    out.push({
      id: r.id, name: firstNameOf(r.contact_name, r.title), points, deal, minutesAgo: Math.max(0, Math.floor((now.getTime() - c) / MINUTE)),
      assignedTo: r.assigned_to, contactId: r.contact_id, conversationId: r.conversation_id, source: r.source,
    })
  }
  return out.sort((a, b) => b.points - a.points)
}

/** The top-10% deal value per currency over the last DEAL_DAYS days (MIN_DEALS or more in that currency). Never throws. */
export async function loadDealLines(accountId: string, now: Date, fallbackCurrency = 'INR'): Promise<DealLines> {
  try {
    const rows = await prisma.$queryRaw<Array<{ currency: string; line: number | null; n: number }>>(Prisma.sql`
      SELECT upper(COALESCE(NULLIF(trim(d.currency), ''), ${fallbackCurrency})) AS currency,
             percentile_cont(0.9) WITHIN GROUP (ORDER BY d.value::float8) AS line,
             count(*)::int AS n
        FROM deals d
       WHERE d.account_id = ${accountId}::uuid AND d.value > 0 AND d.created_at >= ${new Date(now.getTime() - DEAL_DAYS * 86_400_000)}
       GROUP BY 1`)
    return new Map(rows.filter((r) => Number(r.n) >= MIN_DEALS && r.line !== null && Number(r.line) > 0).map((r) => [r.currency, Number(r.line)]))
  } catch (err) {
    console.warn('[lead-decisions] deal lines not loaded:', err instanceof Error ? err.message : err)
    return new Map()
  }
}

/** Leads someone already called today: a logged call on the lead, or a phone call with its contact. */
export async function calledSince(accountId: string, leads: Array<{ id: string; contactId: string | null }>, since: Date): Promise<Set<string>> {
  const out = new Set<string>()
  if (leads.length === 0) return out
  const [acts, calls] = await Promise.all([
    prisma.leadActivity.findMany({ where: { account_id: accountId, lead_id: { in: leads.map((l) => l.id) }, type: 'call', created_at: { gte: since } }, select: { lead_id: true } }),
    prisma.call.findMany({
      where: { account_id: accountId, contact_id: { in: leads.map((l) => l.contactId).filter((x): x is string => !!x) }, started_at: { gte: since }, status: { in: ['in_progress', 'completed'] }, OR: [{ handled_by: 'agent' }, { direction: 'outbound' }] },
      select: { contact_id: true },
    }).catch(() => [] as Array<{ contact_id: string | null }>),
  ])
  for (const a of acts) if (a.lead_id) out.add(a.lead_id)
  const contacts = new Set(calls.map((c) => c.contact_id).filter(Boolean))
  for (const l of leads) if (l.contactId && contacts.has(l.contactId)) out.add(l.id)
  return out
}

export type BigAskResult = 'asked' | 'queued' | 'open' | 'capped' | 'skipped'

const label20 = (text: string, fallback: string) => (text.length <= 20 ? text : fallback)

export async function raiseBigLead(args: {
  accountId: string
  lead: BigLead
  ownerName: string | null
  dayKey: string
  /** Start of the business day (the cap counts from it); the last 24 hours when not given. */
  dayStart?: Date
  settings: Pick<DecisionSettings, 'escalateAfterMinutes' | 'defaultAfterMinutes'>
  now: Date
}): Promise<BigAskResult> {
  const { accountId, lead } = args
  const today = await prisma.leadAgentDecision.count({
    where: { account_id: accountId, kind: 'big_lead', created_at: { gte: args.dayStart ?? new Date(args.now.getTime() - 24 * 60 * MINUTE) } },
  })
  if (today >= MAX_BIG_ASKS_PER_DAY) return 'capped'
  const owner = lead.assignedTo ? cleanLine(args.ownerName ?? '', 20).split(' ')[0] || 'the owner' : null
  let people: DecisionOption[] = []
  if (owner) {
    people = [{ key: 'call_owner', label: label20(`Ask ${owner} to call`, 'Ask owner to call'), recommended: true }]
  } else {
    // Nobody owns it: whoever is picked gets the lead and a "call now" follow-up.
    const rec = await recommendAssignees(accountId, lead.source, args.now, 3)
    people = rec.options.filter((o) => o.key.startsWith('agent:'))
  }
  const fields = [
    { label: 'Lead', value: lead.name },
    ...(lead.deal ? [{ label: 'Deal', value: formatMoney(lead.deal.amount, lead.deal.currency) }] : []),
    { label: 'Score', value: String(Math.round(lead.points)) },
    { label: 'Last message', value: lead.minutesAgo <= 1 ? 'just now' : `${lead.minutesAgo} min ago` },
    { label: 'With', value: owner ?? 'Nobody yet' },
    { label: 'Why asking', value: lead.deal ? 'One of your biggest deals, and they are writing now' : 'A very high score, and they are writing now' },
  ]
  const { row, delivered, decided } = await raiseDecisionCounted({
    accountId, kind: 'big_lead', urgent: true, leadId: lead.id, conversationId: lead.conversationId, contactId: lead.contactId,
    question: {
      headline: `Big lead writing now: call ${lead.name === 'A customer' ? 'the customer' : lead.name}?`,
      fields,
      options: withSnooze([...people, { key: 'call_me', label: 'I’ll call' }]),
    },
    recommendation: lead.assignedTo ? { owner_id: lead.assignedTo } : null,
    dedupeKey: `bigcall:${lead.id}:${args.dayKey}`, settings: args.settings, now: args.now,
  })
  if (!row) return 'open'
  return delivered > 0 || decided ? 'asked' : 'queued'
}

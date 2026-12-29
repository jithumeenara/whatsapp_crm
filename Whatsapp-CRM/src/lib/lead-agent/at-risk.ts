/**
 * Lead AI step 5: "money at risk" — the good leads (score 60+, or Hot) that are
 * slipping today, why, and what their open Pipeline deals are worth. Used by the
 * morning summary and by the "move it to someone else?" question.
 *
 * pickAtRisk / atRiskLines / formatMoney are pure; loadAtRiskRows is one
 * account-scoped query. Arithmetic only, no AI. No next/server imports (the
 * sweep started by server.ts reaches this).
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cleanLine, maskPhones } from '@/lib/notifications/member-alerts'
import { WAITING_NUDGE_HOURS } from './plan'

/** A lead this good is worth a line in the summary. A Hot lead without a number counts as this. */
export const GOOD_SCORE = 60
/** Leads looked at per summary: the best first. */
export const AT_RISK_ROWS = 500
/** A customer who wrote longer ago than this is an old chat, not one waiting today. */
export const MAX_WAIT_HOURS = 7 * 24
export const SUMMARY_LEADS = 5

export interface AtRiskRow {
  id: string
  title: string
  contact_name: string | null
  contact_id: string | null
  source: string
  conversation_id: string | null
  score: string
  score_points: number | null
  assigned_to: string | null
  updated_at: Date
  /** The customer's newest message in any of their chats. */
  last_customer_at: Date | null
  /** The newest message from the team or the bot after which nobody waits. */
  last_reply_at: Date | null
  /** Pending follow-ups past their time. */
  overdue: number
  /** Open Pipeline deals for this lead, value above 0. */
  deals: Array<{ id: string; currency: string | null; value: number }>
}

export type RiskReason = 'no_owner' | 'waiting' | 'overdue' | 'quiet'

export interface AtRiskLead {
  id: string
  name: string
  points: number
  /** How the score is shown: "score 82", or "Hot" when the number is missing or below the line. */
  scoreText: string
  reasons: RiskReason[]
  /** Whole hours the customer has waited, when that is a reason. */
  waitingHours: number | null
  assignedTo: string | null
  contactId: string | null
  conversationId: string | null
  source: string
  value: Money[]
}

export interface Money { currency: string; amount: number }

export interface AtRisk {
  leads: AtRiskLead[]
  /** Open deal value of all at-risk leads, per currency, each deal once. */
  money: Money[]
  /** At-risk leads with no open deal value. */
  withoutValue: number
}

const HOUR = 3_600_000

/** A plain name word: letters (any script) and marks, with ' ’ - inside. Never a link, a number, an e-mail or markup. */
const NAME_WORD = /^[\p{L}\p{M}][\p{L}\p{M}'’-]*$/u

/** The first word of a name, never a phone number, e-mail or link (profile names come from the customer). */
export function firstNameOf(contact: string | null, title: string): string {
  for (const raw of [contact, title]) {
    const word = cleanLine(maskPhones(String(raw ?? '')), 60).split(/\s+/)[0] ?? ''
    if (word && NAME_WORD.test(word)) return word
  }
  return 'A customer'
}

function addTo(list: Money[], currency: string, amount: number): void {
  const m = list.find((x) => x.currency === currency)
  if (m) m.amount += amount
  else list.push({ currency, amount })
}

export function pickAtRisk(rows: AtRiskRow[], now: Date, warnHours: number, fallbackCurrency = 'INR'): AtRisk {
  const leads: AtRiskLead[] = []
  const money: Money[] = []
  const seenDeals = new Set<string>()
  let withoutValue = 0
  for (const r of rows) {
    // A Hot lead is good whatever its number says (it sorts with the 60s).
    const hot = r.score === 'hot'
    const good = r.score_points !== null && r.score_points >= GOOD_SCORE
    if (!good && !hot) continue
    const points = good ? (r.score_points as number) : GOOD_SCORE
    const scoreText = good ? `score ${points}` : 'Hot'
    const reasons: RiskReason[] = []
    let waitingHours: number | null = null
    if (!r.assigned_to) reasons.push('no_owner')
    const c = r.last_customer_at?.getTime() ?? null
    if (c !== null && (!r.last_reply_at || r.last_reply_at.getTime() < c) && now.getTime() - c >= WAITING_NUDGE_HOURS * HOUR && now.getTime() - c <= MAX_WAIT_HOURS * HOUR) {
      reasons.push('waiting')
      waitingHours = Math.floor((now.getTime() - c) / HOUR)
    }
    if (r.overdue > 0) reasons.push('overdue')
    if (warnHours > 0 && now.getTime() - r.updated_at.getTime() >= warnHours * HOUR && !reasons.includes('waiting')) reasons.push('quiet')
    if (reasons.length === 0) continue

    const value: Money[] = []
    for (const d of Array.isArray(r.deals) ? r.deals : []) {
      const amount = Number(d?.value)
      if (!Number.isFinite(amount) || amount <= 0) continue
      const currency = cleanLine(d.currency ?? '', 8).toUpperCase() || fallbackCurrency
      addTo(value, currency, amount)
      if (!seenDeals.has(d.id)) { seenDeals.add(d.id); addTo(money, currency, amount) }
    }
    if (value.length === 0) withoutValue++
    leads.push({
      id: r.id, name: firstNameOf(r.contact_name, r.title), points, scoreText, reasons, waitingHours, assignedTo: r.assigned_to,
      contactId: r.contact_id, conversationId: r.conversation_id, source: r.source, value,
    })
  }
  leads.sort((a, b) => b.points - a.points)
  return { leads, money, withoutValue }
}

export function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount)
  } catch {
    return `${Math.round(amount)} ${currency}`
  }
}

const REASON_TEXT: Record<RiskReason, (l: AtRiskLead) => string> = {
  no_owner: () => 'no owner',
  waiting: (l) => `customer waiting ${l.waitingHours ?? WAITING_NUDGE_HOURS} h`,
  overdue: () => 'follow-up overdue',
  quiet: () => 'nothing done for a while',
}

/** The summary lines: empty when nothing is at risk. */
export function atRiskLines(r: AtRisk, max = SUMMARY_LEADS): string[] {
  const n = r.leads.length
  if (n === 0) return []
  const leads = `${n} good lead${n === 1 ? '' : 's'}`
  const head = r.money.length > 0
    ? `Money at risk: ${r.money.map((m) => formatMoney(m.amount, m.currency)).join(' and ')} in ${leads}${r.withoutValue > 0 ? ` (${r.withoutValue} ${r.withoutValue === 1 ? 'has' : 'have'} no deal value)` : ''}`
    : `${leads} at risk (no deal values set)`
  const lines = [head]
  for (const l of r.leads.slice(0, max)) {
    const worth = l.value.length > 0 ? ` · ${l.value.map((m) => formatMoney(m.amount, m.currency)).join(' and ')}` : ''
    lines.push(`• ${l.name}, ${l.scoreText}: ${l.reasons.map((x) => REASON_TEXT[x](l)).join(', ')}${worth}`)
  }
  if (n > max) lines.push(`…and ${n - max} more on the Leads page`)
  return lines
}

/** A customer left this long by the lead's owner is worth asking the business owner about. */
export const STUCK_HOURS = 4

/** Leads to ask "move it to someone else?" about: they have an owner, and the customer has waited STUCK_HOURS+. Best first. */
export function stuckCandidates(r: AtRisk, minHours = STUCK_HOURS): AtRiskLead[] {
  return r.leads.filter((l) => l.assignedTo && l.reasons.includes('waiting') && (l.waitingHours ?? 0) >= minHours)
}

/** The good open leads of one account, best first, with what the summary needs. */
export async function loadAtRiskRows(accountId: string, now: Date, db: Pick<typeof prisma, '$queryRaw'> = prisma): Promise<AtRiskRow[]> {
  const rows = await db.$queryRaw<Array<Omit<AtRiskRow, 'deals'> & { deals: unknown }>>(Prisma.sql`
    SELECT l.id::text AS id, l.title, ct.name AS contact_name, l.contact_id::text AS contact_id, l.source,
           l.score, l.score_points::int AS score_points, l.assigned_to::text AS assigned_to, l.updated_at,
           cm.created_at AS last_customer_at, cm.conversation_id::text AS conversation_id,
           (SELECT max(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id
             WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id
               AND m.sender_type IN ('agent', 'bot') AND m.status <> 'failed' AND m.deleted_at IS NULL) AS last_reply_at,
           (SELECT count(*)::int FROM follow_ups f
             WHERE f.account_id = ${accountId}::uuid AND f.lead_id = l.id AND f.status = 'pending' AND f.due_at < ${now.toISOString()}::timestamptz) AS overdue,
           (SELECT COALESCE(json_agg(json_build_object('id', d.id, 'currency', d.currency, 'value', d.value::float8)), '[]'::json)
              FROM deals d
             WHERE d.account_id = ${accountId}::uuid AND d.status = 'open' AND d.value > 0
               AND (d.lead_id = l.id OR (d.lead_id IS NULL AND l.contact_id IS NOT NULL AND d.contact_id = l.contact_id))) AS deals
      FROM leads l
      LEFT JOIN contacts ct ON ct.id = l.contact_id AND ct.account_id = ${accountId}::uuid
      LEFT JOIN LATERAL (
        SELECT m.created_at, m.conversation_id FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND m.sender_type = 'customer' AND m.deleted_at IS NULL
         ORDER BY m.created_at DESC LIMIT 1
      ) cm ON true
     WHERE l.account_id = ${accountId}::uuid AND l.status <> 'closed' AND l.converted_at IS NULL AND l.lost_at IS NULL
       AND l.is_hidden = false AND l.ai_suggested = false
       AND (l.score_points >= ${GOOD_SCORE}::int OR l.score = 'hot')
     ORDER BY CASE WHEN l.score = 'hot' THEN GREATEST(COALESCE(l.score_points, 0), ${GOOD_SCORE}::int) ELSE l.score_points END DESC NULLS LAST, l.updated_at DESC
     LIMIT ${AT_RISK_ROWS}::int`)
  return rows.map((r) => ({ ...r, deals: Array.isArray(r.deals) ? (r.deals as AtRiskRow['deals']) : [] }))
}

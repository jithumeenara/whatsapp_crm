/**
 * Branch figures: the same numbers as the Lead and Sales reports
 * (src/lib/reports/summary.ts), split by branch.
 *
 * A lead's branch is its own choice (leads.branch_id, set by a supervisor)
 * or else the branch of the WhatsApp number it came in on
 * (whatsapp_config.branch_id). A branch that is switched off, a lead with
 * neither, or a deal or call with no lead is "Unassigned", so the lines
 * always add up to the business's total. Deals follow their lead. Calls
 * with no lead at all are counted apart ("not linked to a lead").
 *
 * What is counted, and with which rule, is summary.ts's:
 * - leads: the cohort (cohortSql) — came in during the period;
 * - won / lost: closed in the period, by converted_at / lost_at, hidden
 *   and assistant-suggested leads left out (wonLost);
 * - revenue: won deals by won_at (money);
 * - calls: lead_activities of type call (calls).
 * The database test (branches.db.test.ts) holds the two together.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cohortSql, type Money } from './summary'

export interface BranchLine {
  /** null = Unassigned. */
  id: string | null
  name: string
  leads: number
  won: number
  lost: number
  calls: number
  connected: number
  revenue: Money[]
}

export interface BranchBreakdown {
  /** Active branches, in the order they were made, zeros included. */
  branches: BranchLine[]
  unassigned: BranchLine
  /** Calls with no lead: in no line above, in the business's call total. */
  unlinkedCalls: number
  /** When the first branch was made: leads from before follow today's number setup. */
  setupAt?: Date | null
}

/**
 * A lead's effective branch: its own branch if that is switched on, else its
 * number's branch if that is switched on, else none (Unassigned).
 */
export const effectiveBranchJoin = Prisma.sql`
  LEFT JOIN whatsapp_config wc ON wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id
  LEFT JOIN branches eb ON eb.id = (
    SELECT x.id FROM branches x
    WHERE x.account_id = l.account_id AND x.is_active = true AND x.id IN (l.branch_id, wc.branch_id)
    ORDER BY (x.id = l.branch_id) DESC LIMIT 1)`

const blank = (id: string | null, name: string): BranchLine => ({ id, name, leads: 0, won: 0, lost: 0, calls: 0, connected: 0, revenue: [] })

interface Rows {
  branches: Array<{ id: string; name: string }>
  leads: Array<{ branch_id: string | null; leads: bigint | number }>
  closed: Array<{ branch_id: string | null; won: bigint | number; lost: bigint | number }>
  revenue: Array<{ branch_id: string | null; currency: string | null; amount: Prisma.Decimal | number | null; deals: bigint | number; with_amount: bigint | number }>
  calls: Array<{ branch_id: string | null; linked: boolean; total: bigint | number; connected: bigint | number }>
}

/** Pure: joins the grouped rows into one line per branch plus Unassigned. */
export function assembleBranches(r: Rows): BranchBreakdown {
  const known = new Set(r.branches.map((b) => b.id))
  const lines = new Map<string, BranchLine>(r.branches.map((b) => [b.id, blank(b.id, b.name)]))
  const unassigned = blank(null, 'Unassigned')
  // A row for a branch we do not list (switched off in between) belongs to Unassigned.
  const line = (id: string | null) => (id && known.has(id) ? lines.get(id)! : unassigned)
  let unlinkedCalls = 0
  for (const x of r.leads) line(x.branch_id).leads += Number(x.leads)
  for (const x of r.closed) { const l = line(x.branch_id); l.won += Number(x.won); l.lost += Number(x.lost) }
  for (const x of r.revenue) {
    const l = line(x.branch_id)
    const currency = x.currency ?? 'INR'
    const m = l.revenue.find((y) => y.currency === currency) ?? (l.revenue[l.revenue.length] = { currency, amount: 0, deals: 0, withAmount: 0 })
    m.amount += Number(x.amount ?? 0); m.deals += Number(x.deals); m.withAmount += Number(x.with_amount)
  }
  for (const x of r.calls) {
    if (!x.linked) { unlinkedCalls += Number(x.total); continue }
    const l = line(x.branch_id)
    l.calls += Number(x.total); l.connected += Number(x.connected)
  }
  return { branches: [...lines.values()], unassigned, unlinkedCalls }
}

export async function branchBreakdown(a: { accountId: string; from: Date; to: Date; db?: typeof prisma }): Promise<BranchBreakdown> {
  const db = a.db ?? prisma
  const acc = a.accountId
  const cohort = cohortSql({ accountId: acc, userId: null, db }, a.from, a.to)
  const [branches, leads, closed, revenue, calls, setup] = await Promise.all([
    db.$queryRaw<Array<{ id: string; name: string }>>`
      SELECT id::text AS id, name FROM branches WHERE account_id = ${acc}::uuid AND is_active = true ORDER BY created_at ASC, id ASC`,
    db.$queryRaw<Rows['leads']>`
      SELECT eb.id::text AS branch_id, count(*) AS leads
      FROM leads l ${effectiveBranchJoin}
      WHERE ${cohort}
      GROUP BY eb.id`,
    db.$queryRaw<Rows['closed']>`
      SELECT eb.id::text AS branch_id,
        count(*) FILTER (WHERE l.converted_at >= ${a.from} AND l.converted_at < ${a.to}) AS won,
        count(*) FILTER (WHERE l.converted_at IS NULL AND l.lost_at >= ${a.from} AND l.lost_at < ${a.to}) AS lost
      FROM leads l ${effectiveBranchJoin}
      WHERE l.account_id = ${acc}::uuid AND l.is_hidden = false AND l.ai_suggested = false AND l.status = 'closed'
      GROUP BY eb.id`,
    db.$queryRaw<Rows['revenue']>`
      SELECT eb.id::text AS branch_id, d.currency, sum(d.value) AS amount, count(*) AS deals,
        count(*) FILTER (WHERE d.value > 0) AS with_amount
      FROM deals d
      LEFT JOIN leads l ON l.id = d.lead_id AND l.account_id = d.account_id
      ${effectiveBranchJoin}
      WHERE d.account_id = ${acc}::uuid AND d.status = 'won' AND d.won_at >= ${a.from} AND d.won_at < ${a.to}
      GROUP BY eb.id, d.currency`,
    db.$queryRaw<Rows['calls']>`
      SELECT eb.id::text AS branch_id, (l.id IS NOT NULL) AS linked, count(*) AS total,
        count(*) FILTER (WHERE (a.metadata->>'connected')::boolean) AS connected
      FROM lead_activities a
      LEFT JOIN leads l ON l.id = a.lead_id AND l.account_id = a.account_id
      ${effectiveBranchJoin}
      WHERE a.account_id = ${acc}::uuid AND a.type = 'call' AND a.created_at >= ${a.from} AND a.created_at < ${a.to}
      GROUP BY eb.id, (l.id IS NOT NULL)`,
    db.$queryRaw<Array<{ at: Date | null }>>`SELECT min(created_at) AS at FROM branches WHERE account_id = ${acc}::uuid`,
  ])
  return { ...assembleBranches({ branches, leads, closed, revenue, calls }), setupAt: setup[0]?.at ?? null }
}

/**
 * Does this business have a branch switched on? The Branch report is hidden
 * until it does. A server that has not run migration 225 yet has none.
 */
export async function hasBranches(accountId: string, db: Pick<typeof prisma, '$queryRaw'> = prisma): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<Array<{ n: bigint | number }>>`SELECT count(*) AS n FROM branches WHERE account_id = ${accountId}::uuid AND is_active = true`
    return Number(rows[0]?.n ?? 0) > 0
  } catch (err) {
    console.error('[branches] could not check for branches:', err instanceof Error ? err.message : err)
    return false
  }
}

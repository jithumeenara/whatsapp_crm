/**
 * Lead AI step 6b: "Best closer", a choice under "Who gets new leads".
 *
 * A new lead goes to the person who wins most leads like it: same source
 * (Instagram, website, ...) when the team has closed enough of those, else
 * all leads. Only people signed in and on shift count, as for round robin,
 * and nobody gets far more open leads than the least busy one (LOAD_GAP), so
 * the best closer is not buried. Rates are pulled toward the team's average
 * (SMOOTH leads' worth), so one lucky win never makes a "best" closer. When
 * nobody stands out (no history yet, or a tie), the team takes turns.
 *
 * Won and lost are counted like Reports: closed leads, won = converted_at.
 *
 * No next/server imports: reachable from the sweep started by server.ts.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { findAgents } from '@/lib/flows/agent-routing'
import { takeTurn } from '@/lib/agents/rotation'
import { sourceLabel } from '@/lib/leads/win-lift'
import { chooseAssignee, type AssigneeChoice } from '@/lib/agents/assign'

export const CLOSER_DAYS = 180
/** The team's closed leads of one source needed before judging by that source. */
export const MIN_SOURCE_CLOSED = 10
/** How many leads' worth of the team average each person's rate is mixed with. */
export const SMOOTH = 5
/** Nobody gets a lead while they hold this many more open leads than the least busy available person. */
export const LOAD_GAP = 5
const WORKING_ROLES = ['agent', 'supervisor']
const DAY = 86_400_000
/** Rates closer than this are a tie. */
const TIE = 0.005

export interface CloserFacts {
  userId: string
  fullName: string
  role: string
  online: boolean
  onShift: boolean
  openLeads: number
  /** Closed leads of this source given to them (CLOSER_DAYS), and how many were won. */
  sourceClosed: number
  sourceWon: number
  /** All their closed leads, and how many were won. */
  closed: number
  won: number
}

export interface CloserPick {
  /** The people to take turns between: one when somebody stands out. Empty = nobody available. */
  pool: CloserFacts[]
  /** Why, for the lead's timeline (no name: the caller adds it). */
  why: string
  /** The number of available people left out because they already hold many open leads. */
  busySkipped: number
}

/** Pure. */
export function pickBestCloser(facts: CloserFacts[], source: string | null): CloserPick {
  const working = facts.filter((f) => WORKING_ROLES.includes(f.role))
  const team = working.length > 0 ? working : facts // a business with only owners/admins
  const available = team.filter((f) => f.online && f.onShift)
  if (available.length === 0) return { pool: [], why: 'nobody in the team is available right now', busySkipped: 0 }

  const minOpen = Math.min(...available.map((f) => f.openLeads))
  const free = available.filter((f) => f.openLeads <= minOpen + LOAD_GAP)
  const busySkipped = available.length - free.length
  if (free.length === 1) return { pool: free, why: busySkipped > 0 ? 'the only one without many open leads' : 'the only one available', busySkipped }

  const src = (source ?? '').trim()
  const teamSourceClosed = team.reduce((s, f) => s + f.sourceClosed, 0)
  const bySource = src !== '' && teamSourceClosed >= MIN_SOURCE_CLOSED
  const closedOf = (f: CloserFacts) => (bySource ? f.sourceClosed : f.closed)
  const wonOf = (f: CloserFacts) => (bySource ? f.sourceWon : f.won)
  const teamClosed = team.reduce((s, f) => s + closedOf(f), 0)
  const teamWon = team.reduce((s, f) => s + wonOf(f), 0)
  const p = teamClosed > 0 ? teamWon / teamClosed : 0
  if (teamClosed === 0 || teamWon === 0) {
    return { pool: free, why: 'no won leads to learn from yet, so next in turn', busySkipped }
  }
  const rate = (f: CloserFacts) => (wonOf(f) + SMOOTH * p) / (closedOf(f) + SMOOTH)
  const best = Math.max(...free.map(rate))
  // The strong closers are away or busy and nobody free beats the team average: not a "best" closer, just turns.
  if (best <= p + TIE) return { pool: free, why: 'nobody available stands out, so next in turn', busySkipped }
  const top = free.filter((f) => rate(f) >= best - TIE)
  if (top.length === free.length && free.length > 1) {
    return { pool: free, why: 'nobody stands out yet, so next in turn', busySkipped }
  }
  if (top.length > 1) return { pool: top, why: 'equal best closers, so next in turn between them', busySkipped }
  const f = top[0]
  const label = bySource ? sourceLabel(src) : 'leads'
  const what = bySource ? label.charAt(0).toLowerCase() + label.slice(1) : 'leads'
  return { pool: top, why: `best closer: won ${wonOf(f)} of ${closedOf(f)} ${what}`, busySkipped }
}

/** The people who could take a lead, with their open leads and closing record. Everything is scoped to the account. */
export async function loadCloserFacts(accountId: string, source: string | null, now: Date): Promise<CloserFacts[]> {
  const agents = await findAgents({ accountId })
  if (agents.length === 0) return []
  const ids = agents.map((a) => a.userId)
  const since = new Date(now.getTime() - CLOSER_DAYS * DAY).toISOString()
  const src = (source ?? '').trim().toLowerCase()
  const [open, record] = await Promise.all([
    prisma.lead.groupBy({
      by: ['assigned_to'],
      where: { account_id: accountId, assigned_to: { in: ids }, status: { not: 'closed' }, converted_at: null, lost_at: null, is_hidden: false, ai_suggested: false },
      _count: { _all: true },
    }),
    prisma.$queryRaw<Array<{ user_id: string; closed: number; won: number; source_closed: number; source_won: number }>>(Prisma.sql`
      SELECT l.assigned_to::text AS user_id,
        count(*)::int AS closed,
        count(*) FILTER (WHERE l.converted_at IS NOT NULL)::int AS won,
        count(*) FILTER (WHERE lower(btrim(coalesce(l.source, ''))) = ${src})::int AS source_closed,
        count(*) FILTER (WHERE lower(btrim(coalesce(l.source, ''))) = ${src} AND l.converted_at IS NOT NULL)::int AS source_won
      FROM leads l
      WHERE l.account_id = ${accountId}::uuid AND l.assigned_to = ANY(${ids}::uuid[])
        AND l.status = 'closed' AND l.is_hidden = false AND l.ai_suggested = false
        AND (l.converted_at >= ${since}::timestamptz OR (l.converted_at IS NULL AND l.lost_at >= ${since}::timestamptz))
      GROUP BY l.assigned_to
    `),
  ])
  const openBy = new Map(open.map((r) => [r.assigned_to ?? '', r._count._all]))
  const recordBy = new Map(record.map((r) => [r.user_id, r]))
  return agents.map((a) => {
    const r = recordBy.get(a.userId)
    return {
      userId: a.userId, fullName: a.fullName, role: a.role, online: a.online, onShift: a.onShift,
      openLeads: openBy.get(a.userId) ?? 0,
      sourceClosed: src ? r?.source_closed ?? 0 : 0, sourceWon: src ? r?.source_won ?? 0 : 0,
      closed: r?.closed ?? 0, won: r?.won ?? 0,
    }
  })
}

/** "Best closer" for one lead: the person, or null (left in the pool) with the reason. */
export async function chooseBestCloser(args: { accountId: string; source: string | null; now: Date; scope: string }): Promise<AssigneeChoice> {
  let facts: CloserFacts[]
  try {
    facts = await loadCloserFacts(args.accountId, args.source, args.now)
  } catch (err) {
    // Never leave a lead unassigned because the numbers could not be read: the team takes turns this time.
    console.error('[lead-agent] best closer could not be worked out, taking turns:', err instanceof Error ? err.message : err)
    const turn = await chooseAssignee({ accountId: args.accountId, method: 'round_robin', scope: args.scope })
    return turn.userId ? { ...turn, reason: `${turn.reason} (best closer could not be worked out just now)` } : turn
  }
  const pick = pickBestCloser(facts, args.source)
  if (pick.pool.length === 0) return { userId: null, name: null, reason: `${pick.why} — left in the pool` }
  const chosen = pick.pool.length === 1 ? pick.pool[0] : await takeTurn(args.accountId, args.scope, pick.pool)
  if (!chosen) return { userId: null, name: null, reason: 'nobody could be chosen — left in the pool' }
  const busy = pick.busySkipped > 0 ? `; ${pick.busySkipped} skipped: already ${pick.busySkipped === 1 ? 'has' : 'have'} many open leads` : ''
  return { userId: chosen.userId, name: chosen.fullName, reason: `${chosen.fullName} — ${pick.why}${busy}` }
}

/**
 * Who to suggest for a lead the router was unsure about. The ranking is a
 * pure function (tested on its own); the loader gathers the few numbers it
 * needs with three account-scoped queries.
 *
 * Order: people who are online and on shift first, then the fewest open
 * leads, then the best won-rate in the last 90 days on the same lead source
 * (only when they have at least MIN_SAMPLE leads of it), then name.
 */
import { prisma } from '@/lib/db'
import { findAgents } from '@/lib/flows/agent-routing'
import type { DecisionOption } from './contract'

export const MIN_SAMPLE = 3
const DAY = 86_400_000

export interface AgentFacts {
  userId: string
  firstName: string
  online: boolean
  onShift: boolean
  openLeads: number
  /** Leads of this source given to them in the last 90 days, and how many were won. */
  sourceLeads: number
  sourceWon: number
}

export interface RankedAgent extends AgentFacts {
  available: boolean
  winRate: number | null
  /** Set on the top available pick. */
  why?: string
}

export function rankAgents(facts: AgentFacts[], source: string | null): RankedAgent[] {
  const ranked: RankedAgent[] = facts.map((f) => ({
    ...f,
    available: f.online && f.onShift,
    winRate: f.sourceLeads >= MIN_SAMPLE ? f.sourceWon / f.sourceLeads : null,
  }))
  ranked.sort((a, b) =>
    Number(b.available) - Number(a.available) ||
    a.openLeads - b.openLeads ||
    (b.winRate ?? -1) - (a.winRate ?? -1) ||
    a.firstName.localeCompare(b.firstName))
  const top = ranked[0]
  if (top?.available) {
    const parts = ['online']
    const fewest = ranked.every((r) => r === top || !r.available || r.openLeads >= top.openLeads)
    if (fewest && ranked.filter((r) => r.available).length > 1) parts.push(`fewest open leads (${top.openLeads})`)
    else if (ranked.filter((r) => r.available).length === 1) parts.push('the only one available')
    if (top.winRate !== null && source) parts.push(`wins ${Math.round(top.winRate * 100)}% of ${source} leads`)
    top.why = parts.join(' · ')
  }
  return ranked
}

/** Options for an ask: up to `max` people (best first), the top available one marked, then "Leave in pool". */
export function assignOptions(ranked: RankedAgent[], max: number): DecisionOption[] {
  const picks = ranked.slice(0, max)
  const opts: DecisionOption[] = picks.map((r, i) => ({
    key: `agent:${r.userId}` as const,
    label: `${r.firstName.slice(0, 10)} · ${r.openLeads} lead${r.openLeads === 1 ? '' : 's'}`,
    ...(r.available ? { online: true } : {}),
    ...(i === 0 && r.available ? { recommended: true, ...(r.why ? { why: r.why } : {}) } : {}),
  }))
  opts.push({ key: 'pool', label: 'Leave in pool' })
  return opts
}

/** The people who could take a lead, with the numbers the ranking uses. Everything is scoped to the account. */
export async function loadAgentFacts(accountId: string, source: string | null, now: Date): Promise<AgentFacts[]> {
  const agents = await findAgents({ accountId })
  if (agents.length === 0) return []
  const ids = agents.map((a) => a.userId)
  const since = new Date(now.getTime() - 90 * DAY)
  const [open, bySource] = await Promise.all([
    prisma.lead.groupBy({
      by: ['assigned_to'],
      where: { account_id: accountId, assigned_to: { in: ids }, status: { not: 'closed' }, converted_at: null, lost_at: null, is_hidden: false },
      _count: { _all: true },
    }),
    source
      ? prisma.lead.groupBy({
          by: ['assigned_to', 'converted_at'],
          where: { account_id: accountId, assigned_to: { in: ids }, source, created_at: { gte: since } },
          _count: { _all: true },
        }).catch(() => [])
      : Promise.resolve([]),
  ])
  const openBy = new Map(open.map((r) => [r.assigned_to ?? '', r._count._all]))
  const total = new Map<string, number>()
  const won = new Map<string, number>()
  for (const r of bySource) {
    const id = r.assigned_to ?? ''
    total.set(id, (total.get(id) ?? 0) + r._count._all)
    if (r.converted_at) won.set(id, (won.get(id) ?? 0) + r._count._all)
  }
  return agents.map((a) => ({
    userId: a.userId,
    firstName: (a.fullName ?? '').trim().split(/\s+/)[0] || 'Someone',
    online: a.online,
    onShift: a.onShift,
    openLeads: openBy.get(a.userId) ?? 0,
    sourceLeads: total.get(a.userId) ?? 0,
    sourceWon: won.get(a.userId) ?? 0,
  }))
}

export async function recommendAssignees(accountId: string, source: string | null, now: Date, max: number): Promise<{ ranked: RankedAgent[]; options: DecisionOption[] }> {
  const ranked = rankAgents(await loadAgentFacts(accountId, source, now), source)
  return { ranked, options: assignOptions(ranked, max) }
}

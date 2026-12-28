/**
 * Who to suggest for a lead the router was unsure about. The ranking is a
 * pure function (tested on its own); the loader gathers the few numbers it
 * needs with three account-scoped queries.
 *
 * Order: people who are online and on shift first (those not on a call
 * before those on one), then the fewest open leads, then the best won-rate
 * in the last 90 days on the same lead source (only when they have at least
 * MIN_SAMPLE leads of it), then name.
 *
 * Every person offered also gets one short line (agentDetail): on a call /
 * online / off shift / not online, their usual first-reply time, and when
 * their shift ends or starts. It is a snapshot taken when the question is
 * asked. Each extra number is optional: when its query fails, the line is
 * simply shorter.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { findAgents } from '@/lib/flows/agent-routing'
import { describeShift, parseWorkingHours } from '@/lib/agents/working-hours'
import { businessTimezone } from '@/lib/ai/human-date'
import type { DecisionOption } from './contract'
import { cleanLine } from './text'

export const MIN_SAMPLE = 3
const DAY = 86_400_000
/** A call row still "in progress" after this long lost its end event: it does not count (the call handler's own rule). */
export const CALL_STALE_MS = 60 * 60_000
/** Usual reply time: their first replies to leads in this many days, and at least this many of them. */
export const REPLY_DAYS = 30
export const MIN_REPLIES = 3
/** A WhatsApp list row description holds 72 characters. */
export const DETAIL_MAX = 72

export interface AgentFacts {
  userId: string
  firstName: string
  online: boolean
  onShift: boolean
  openLeads: number
  /** Leads of this source given to them in the last 90 days, and how many were won. */
  sourceLeads: number
  sourceWon: number
  /** On a call right now. */
  onCall?: boolean
  /** Median minutes from a lead arriving to their first reply (REPLY_DAYS days, MIN_REPLIES or more); null when unknown. */
  replyMinutes?: number | null
  /** describeShift's label for them now, e.g. "Working until 6:00 PM". */
  shiftLabel?: string | null
  /** Set when their working hours are in another zone than the business: the city, e.g. "Dubai". */
  shiftZone?: string | null
}

export interface RankedAgent extends AgentFacts {
  available: boolean
  winRate: number | null
  /** Set on the top available pick. */
  why?: string
}

function replyText(minutes: number): string {
  if (minutes < 90) return `${Math.max(1, Math.round(minutes))} min`
  return `${Math.round((minutes / 60) * 10) / 10} h`
}

function shiftText(label: string | null | undefined, onShift: boolean): string | null {
  if (!label) return null
  const until = /^(?:Working|Night shift) until (.+?)(?: · half day)?$/.exec(label)
  if (until && onShift) return `until ${until[1]}`
  const back = /^Off shift — back (.+)$/.exec(label)
  if (back && !onShift) return `back ${back[1]}`
  return null
}

/**
 * The line is kept with the question and may be read the next day: "today" / "tomorrow" become the weekday
 * in the schedule's own zone. An unknown zone leaves the label as it is.
 */
export function absoluteShift(label: string, timezone: string, now: Date): string {
  if (!/\b(today|tomorrow)\b/.test(label)) return label
  let day: (d: Date) => string
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: timezone })
    day = (d) => fmt.format(d)
  } catch {
    return label
  }
  return label.replace(/\btoday\b/, day(now)).replace(/\btomorrow\b/, day(new Date(now.getTime() + DAY)))
}

/** "Asia/Dubai" → "Dubai". */
const cityOf = (zone: string) => (zone.split('/').pop() ?? zone).replace(/_/g, ' ')

/** One short line about a person, for the people offered in an ask. */
export function agentDetail(f: AgentFacts): string {
  const state = f.onCall ? 'On a call' : !f.online ? 'Not online' : !f.onShift ? 'Off shift' : 'Online'
  const parts = [state]
  if (typeof f.replyMinutes === 'number' && Number.isFinite(f.replyMinutes) && f.replyMinutes >= 0) parts.push(`usually replies in ${replyText(f.replyMinutes)}`)
  const shift = shiftText(f.shiftLabel, f.onShift)
  if (shift) parts.push(f.shiftZone ? `${shift} ${f.shiftZone} time` : shift)
  const line = parts.join(' · ').replace(/[\u0000-\u001f\u007f]/g, ' ')
  const chars = Array.from(line)
  return chars.length <= DETAIL_MAX ? line : `${chars.slice(0, DETAIL_MAX - 1).join('').trimEnd()}…`
}

/** 0: free to pick up now; 1: online and on shift but on a call; 2: everybody else. */
const tier = (r: RankedAgent) => (r.available ? (r.onCall ? 1 : 0) : 2)

export function rankAgents(facts: AgentFacts[], source: string | null): RankedAgent[] {
  const ranked: RankedAgent[] = facts.map((f) => ({
    ...f,
    available: f.online && f.onShift,
    winRate: f.sourceLeads >= MIN_SAMPLE ? f.sourceWon / f.sourceLeads : null,
  }))
  ranked.sort((a, b) =>
    tier(a) - tier(b) ||
    a.openLeads - b.openLeads ||
    (b.winRate ?? -1) - (a.winRate ?? -1) ||
    a.firstName.localeCompare(b.firstName))
  const top = ranked[0]
  if (top?.available) {
    // The best one is on a call only when everybody available is.
    const parts = [top.onCall ? 'online, on a call' : 'online']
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
    // A member with no name is shown by their email: only the part before the @, numbers masked.
    person: cleanLine(r.firstName.split('@')[0] || 'Someone', 20),
    detail: agentDetail(r),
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
  const replySince = new Date(now.getTime() - REPLY_DAYS * DAY)
  const quiet = (what: string) => (err: unknown) => {
    // The line is a courtesy: a failed number only makes it shorter, but the log says why.
    console.warn(`[lead-decisions] agent ${what} not loaded:`, err instanceof Error ? err.message : err)
    return []
  }
  const [open, bySource, hours, calls, replies, zone] = await Promise.all([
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
    prisma.profile.findMany({ where: { account_id: accountId, user_id: { in: ids } }, select: { user_id: true, working_hours: true } }).catch(quiet('working hours')),
    prisma.call.groupBy({
      by: ['agent_id'],
      where: { account_id: accountId, agent_id: { in: ids }, status: 'in_progress', ended_at: null, started_at: { gte: new Date(now.getTime() - CALL_STALE_MS) } },
      _count: { _all: true },
    }).catch(quiet('calls')),
    prisma.$queryRaw<Array<{ uid: string; m: number | null; n: number }>>(Prisma.sql`
      SELECT l.first_response_by::text AS uid,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (l.first_response_at - GREATEST(l.created_at, COALESCE(l.claimed_at, l.created_at)))) / 60) AS m,
             count(*)::int AS n
        FROM leads l
       WHERE l.account_id = ${accountId}::uuid
         AND l.first_response_by = ANY(${ids}::uuid[])
         -- Leads that arrived in the window: an old or imported lead answered today is not a slow reply.
         AND l.created_at >= ${replySince}
         AND l.first_response_at >= GREATEST(l.created_at, COALESCE(l.claimed_at, l.created_at))
       GROUP BY l.first_response_by`).catch(quiet('reply times')),
    businessTimezone(accountId),
  ])
  const shiftBy = new Map<string, { label: string; zone: string | null }>()
  for (const p of hours) {
    const wh = parseWorkingHours(p.working_hours)
    const label = describeShift(wh, now).label
    shiftBy.set(p.user_id, {
      label: wh ? absoluteShift(label, wh.timezone, now) : label,
      zone: wh && wh.timezone && wh.timezone !== zone ? cityOf(wh.timezone) : null,
    })
  }
  const onCall = new Set(calls.map((c) => c.agent_id ?? ''))
  const replyBy = new Map(replies.filter((r) => Number(r.n) >= MIN_REPLIES && r.m !== null).map((r) => [r.uid, Number(r.m)]))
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
    onCall: onCall.has(a.userId),
    replyMinutes: replyBy.get(a.userId) ?? null,
    shiftLabel: shiftBy.get(a.userId)?.label ?? null,
    shiftZone: shiftBy.get(a.userId)?.zone ?? null,
  }))
}

export async function recommendAssignees(accountId: string, source: string | null, now: Date, max: number): Promise<{ ranked: RankedAgent[]; options: DecisionOption[] }> {
  const ranked = rankAgents(await loadAgentFacts(accountId, source, now), source)
  return { ranked, options: assignOptions(ranked, max) }
}

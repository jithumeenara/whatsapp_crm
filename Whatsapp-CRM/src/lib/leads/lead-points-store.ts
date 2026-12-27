/**
 * Lead AI step 2 — where the 0–100 score meets the database.
 *
 *  - refreshAccountPoints: run by the Lead AI sweep (only for workspaces whose
 *    agent is on). Scores a bounded batch of open leads, least recently scored
 *    first, writes the cache columns from migration 242, and sends the lead's
 *    owner one "going quiet" alert per silence (notifyMember, dedupe key).
 *  - livePoints: the lead page, computed fresh every time.
 *
 * Every query is scoped by account_id. The score columns are read and written
 * with plain SQL, so a server without migration 242 keeps working: the
 * refresh fails once with a warning and nothing else changes.
 *
 * No next/server imports: reachable from the sweeps started by server.ts.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readStoredStage, type Signal, type Stage } from '@/lib/ai/temperature'
import { scoreOptions } from '@/lib/ai/temperature-store'
import { dayKey } from '@/lib/audit/zoned'
import { flaggedAmong } from '@/lib/lead-agent/fake-lead'
import {
  goingCold, leadPoints, pushHistory, readHistory, scoreWeekAgo, trendOf,
  type LeadPoints, type PointsInput,
} from './lead-points'
import { buildWinStats, LEARN_DAYS, learnedPoints, type ClosedRow, type WinStats } from './win-lift'

export const REFRESH_LIMIT = 200
/** A lead is scored again at most this often by the sweep. */
export const REFRESH_EVERY_MS = 60 * 60 * 1000

interface LeadScoreRow {
  id: string
  title: string
  status: string
  score: string
  lead_quality: string | null
  call_outcome: string | null
  ai_verdict: string | null
  last_customer_at: Date | null
  converted_at: Date | null
  lost_at: Date | null
  contact_id: string | null
  assigned_to: string | null
  source?: string | null
  ad_id?: string | null
  score_history: unknown
  /** When the sweep last scored it; null = never (first run on this lead). */
  score_at?: Date | null
}

type StageFacts = { stage: Stage; signals: Signal[] }

/** A chat reading older than this says little about today, so it no longer counts. */
export const READING_MAX_AGE_MS = 30 * 86_400_000

/** The newest chat reading per contact, among this account's conversations; old readings are left out. */
async function stagesFor(accountId: string, contactIds: string[], now: Date): Promise<Map<string, StageFacts>> {
  const out = new Map<string, StageFacts>()
  if (!contactIds.length) return out
  try {
    const rows = await prisma.$queryRaw<Array<{ contact_id: string; stage: unknown }>>(Prisma.sql`
      SELECT DISTINCT ON (c.contact_id) c.contact_id, m.stage
      FROM conversation_memory m
      JOIN conversations c ON c.id = m.conversation_id AND c.account_id = ${accountId}::uuid
      WHERE m.account_id = ${accountId}::uuid
        AND m.stage IS NOT NULL
        AND c.contact_id IN (${Prisma.join(contactIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY c.contact_id, m.updated_at DESC
    `)
    for (const r of rows) {
      const reading = readStoredStage(r.stage)
      if (!reading) continue
      const at = Date.parse(reading.at)
      if (!Number.isFinite(at) || now.getTime() - at > READING_MAX_AGE_MS) continue
      out.set(r.contact_id, { stage: reading.stage, signals: reading.signals })
    }
  } catch (err) {
    // No chat readings (S5 never switched on, or an older server): the score works without them.
    console.warn('[lead-points] chat readings not loaded:', err instanceof Error ? err.message : err)
  }
  return out
}

async function overdueFor(accountId: string, leadIds: string[], now: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!leadIds.length) return out
  const rows = await prisma.followUp.groupBy({
    by: ['lead_id'],
    where: { account_id: accountId, lead_id: { in: leadIds }, status: 'pending', due_at: { lt: now } },
    _count: { _all: true },
  })
  for (const r of rows) if (r.lead_id) out.set(r.lead_id, r._count._all)
  return out
}

/**
 * Step 6a: this business's closed leads of the last LEARN_DAYS days, counted by source and ad. A lead counts as won
 * when it was converted and not lost. Failing (an older server) means nothing is learned; the score still works.
 */
export async function loadWinStats(accountId: string, now: Date): Promise<WinStats | null> {
  try {
    const since = new Date(now.getTime() - LEARN_DAYS * 86_400_000).toISOString()
    // Same won/lost rule as Reports (dashboard/performance): a closed lead is won when converted_at is set, else lost when lost_at is.
    const closed = Prisma.sql`l.account_id = ${accountId}::uuid AND l.status = 'closed' AND l.is_hidden = false AND l.ai_suggested = false
        AND (l.converted_at >= ${since}::timestamptz OR (l.converted_at IS NULL AND l.lost_at >= ${since}::timestamptz))`
    const [rows, totals] = await Promise.all([
      prisma.$queryRaw<Array<{ source: string | null; ad_id: string | null; ad_name: string | null; won: boolean; n: number }>>(Prisma.sql`
        SELECT l.source, l.ad_id, max(ac.ad_name) AS ad_name, (l.converted_at IS NOT NULL) AS won, count(*)::int AS n
        FROM leads l
        LEFT JOIN ad_catalog ac ON ac.account_id = ${accountId}::uuid AND ac.ad_id = l.ad_id
        WHERE ${closed}
        GROUP BY l.source, l.ad_id, (l.converted_at IS NOT NULL)
        ORDER BY n DESC
        LIMIT 2000
      `),
      // The business average from all closed leads, so the group cap above never skews it.
      prisma.$queryRaw<Array<{ won: number; closed: number }>>(Prisma.sql`
        SELECT count(*) FILTER (WHERE l.converted_at IS NOT NULL)::int AS won, count(*)::int AS closed
        FROM leads l WHERE ${closed}
      `),
    ])
    return buildWinStats(rows as ClosedRow[], totals[0] ?? null)
  } catch (err) {
    console.warn('[lead-points] won/lost counts not loaded:', err instanceof Error ? err.message : err)
    return null
  }
}

function inputOf(row: LeadScoreRow, ladder: string[], stage: StageFacts | undefined, overdue: number, wins: WinStats | null = null): PointsInput {
  return {
    status: row.status,
    won: row.converted_at !== null,
    lost: row.lost_at !== null,
    score: row.score,
    ladder,
    leadQuality: row.lead_quality,
    callOutcome: row.call_outcome,
    aiVerdict: row.ai_verdict,
    lastCustomerAt: row.last_customer_at,
    overdueFollowUps: overdue,
    stage: stage ?? null,
    learned: learnedPoints(wins, { source: row.source ?? null, adId: row.ad_id ?? null }),
  }
}

const SELECT_COLUMNS = Prisma.sql`
  id, title, status, score, lead_quality, call_outcome, ai_verdict, last_customer_at,
  converted_at, lost_at, contact_id, assigned_to, source, ad_id, score_history, score_at`

/** Leads that never carry a score. Used both when clearing and when reading, so a stale value is never shown or sorted. */
const NOT_SCORED = Prisma.sql`status = 'closed' OR converted_at IS NOT NULL OR lost_at IS NOT NULL OR is_hidden = true OR ai_suggested = true`

let refreshWarned = false

export interface RefreshResult {
  scored: number
  warned: number
}

export async function refreshAccountPoints(args: {
  accountId: string
  now: Date
  tz: string
  /** Staff alerts only inside the team's working hours. */
  teamOpen: boolean
  limit?: number
}): Promise<RefreshResult> {
  const { accountId, now, tz, teamOpen } = args
  const result: RefreshResult = { scored: 0, warned: 0 }
  try {
    // Closed, won, lost, hidden and not-yet-accepted leads carry no score (so they never sort to the top).
    await prisma.$executeRaw(Prisma.sql`
      UPDATE leads SET score_points = NULL, score_reasons = NULL
      WHERE account_id = ${accountId}::uuid AND score_points IS NOT NULL
        AND (${NOT_SCORED})
    `)
    const stale = new Date(now.getTime() - REFRESH_EVERY_MS)
    const rows = await prisma.$queryRaw<LeadScoreRow[]>(Prisma.sql`
      SELECT ${SELECT_COLUMNS} FROM leads
      WHERE account_id = ${accountId}::uuid
        AND status <> 'closed' AND converted_at IS NULL AND lost_at IS NULL
        AND is_hidden = false AND ai_suggested = false
        AND (score_at IS NULL OR score_at < ${stale.toISOString()}::timestamptz)
      ORDER BY score_at ASC NULLS FIRST, created_at DESC
      LIMIT ${Math.max(1, Math.min(args.limit ?? REFRESH_LIMIT, 500))}
    `)
    if (!rows.length) return result

    const ladder = await scoreOptions(accountId)
    const contactIds = [...new Set(rows.map((r) => r.contact_id).filter((v): v is string => !!v))]
    const [stages, overdue, wins] = await Promise.all([stagesFor(accountId, contactIds, now), overdueFor(accountId, rows.map((r) => r.id), now), loadWinStats(accountId, now)])
    const day = dayKey(now, tz)
    // Step 7b: no going-quiet alert on a lead that may be fake.
    const fake = teamOpen ? await flaggedAmong(accountId, rows.map((r) => r.id)) : new Set<string>()

    for (const row of rows) {
      const pts = leadPoints(inputOf(row, ladder, row.contact_id ? stages.get(row.contact_id) : undefined, overdue.get(row.id) ?? 0, wins), now)
      if (!pts) continue
      const history = pushHistory(readHistory(row.score_history), day, pts.points)
      try {
        await prisma.$executeRaw(Prisma.sql`
          UPDATE leads SET
            score_points = ${pts.points}::int,
            score_reasons = ${JSON.stringify(pts.reasons.slice(0, 20))}::jsonb,
            score_at = ${now.toISOString()}::timestamptz,
            score_history = ${JSON.stringify(history)}::jsonb
          WHERE id = ${row.id}::uuid AND account_id = ${accountId}::uuid
        `)
      } catch (err) {
        // One lead that cannot be saved must not block the rest: it goes to the back of the queue.
        // If even that fails (a missing column), the outer catch stops the run as before.
        console.warn('[lead-points] score not saved for one lead:', err instanceof Error ? err.message : err)
        await prisma.$executeRaw(Prisma.sql`UPDATE leads SET score_at = ${now.toISOString()}::timestamptz WHERE id = ${row.id}::uuid AND account_id = ${accountId}::uuid`)
        continue
      }
      result.scored++
      // Never on the first scoring of a lead: switching this on must not flood owners with every old silence.
      if (teamOpen && row.score_at && row.assigned_to && row.last_customer_at && !fake.has(row.id)) {
        if (await warnGoingCold(accountId, row, pts, now)) result.warned++
      }
    }
  } catch (err) {
    if (!refreshWarned) {
      refreshWarned = true
      console.warn('[lead-points] scores not refreshed (migration 242 applied?):', err instanceof Error ? err.message : err)
    }
  }
  return result
}

async function warnGoingCold(accountId: string, row: LeadScoreRow, pts: LeadPoints, now: Date): Promise<boolean> {
  const cold = goingCold({ points: pts, lastCustomerAt: row.last_customer_at }, now)
  if (!cold || !row.assigned_to || !row.last_customer_at) return false
  const { notifyMember } = await import('@/lib/notifications/notify-member')
  const r = await notifyMember({
    accountId,
    userId: row.assigned_to,
    kind: 'reminder',
    title: `Lead going quiet: ${row.title}`,
    body: `A good lead (score ${pts.beforeSilence} while they were talking) has not written for ${cold.quietDays} days. A short message now may bring them back.`,
    link: `/leads/${row.id}`,
    leadId: row.id,
    // One warning per silence: a new message from the customer starts a new one.
    dedupeKey: `lead_cold:${row.id}:${row.last_customer_at.toISOString()}`,
    now,
  })
  return r.stored
}

/** At most this many matching leads are ordered by score; past it the newest ones are used. */
export const SORT_CAP = 5000

/**
 * One page of these leads (already filtered by the caller, same account),
 * best score first; unscored ones last, newest first among equals.
 * Null when the score columns are missing (migration 242 not applied).
 */
/** Step 7b: in the pool, a lead that may be fake goes after the rest. */
const FAKE_LAST = Prisma.sql`EXISTS (SELECT 1 FROM lead_fake_flags f WHERE f.lead_id = leads.id AND f.account_id = leads.account_id AND f.flagged_at IS NOT NULL), `

export async function pageByScore(accountId: string, ids: string[], offset: number, limit: number, fakeLast = false): Promise<string[] | null> {
  if (!ids.length) return []
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM leads
      WHERE account_id = ${accountId}::uuid
        AND id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY ${fakeLast ? FAKE_LAST : Prisma.empty}(CASE WHEN ${NOT_SCORED} THEN NULL ELSE score_points END) DESC NULLS LAST, created_at DESC, id
      OFFSET ${Math.max(0, offset)} LIMIT ${Math.max(1, Math.min(limit, 100))}
    `)
    return rows.map((r) => r.id)
  } catch (err) {
    console.warn('[lead-points] sort by score unavailable:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The stored score of each of these leads (same account), for the list badge. Empty on any failure. */
export async function storedPoints(accountId: string, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!ids.length) return out
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string; score_points: number | null }>>(Prisma.sql`
      SELECT id, score_points FROM leads
      WHERE account_id = ${accountId}::uuid
        AND id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
        AND score_points IS NOT NULL
        AND NOT (${NOT_SCORED})
    `)
    for (const r of rows) if (typeof r.score_points === 'number') out.set(r.id, r.score_points)
  } catch {
    // migration 242 not applied yet: no badges
  }
  return out
}

export interface LiveScore {
  points: number
  reasons: LeadPoints['reasons']
  trend: 'up' | 'down' | 'level' | null
  weekAgo: number | null
  goingQuiet: { quietDays: number } | null
}

/** The lead page: computed now, with the arrow from the stored history. Null for closed leads or a lead of another account. */
export async function livePoints(accountId: string, leadId: string, now: Date, tz: string): Promise<LiveScore | null> {
  const base = await prisma.lead.findFirst({
    where: { id: leadId, account_id: accountId },
    select: {
      id: true, title: true, status: true, score: true, lead_quality: true, call_outcome: true, ai_verdict: true,
      last_customer_at: true, converted_at: true, lost_at: true, contact_id: true, assigned_to: true, source: true, ad_id: true,
    },
  })
  if (!base) return null
  let history: unknown = null
  try {
    const rows = await prisma.$queryRaw<Array<{ score_history: unknown }>>(Prisma.sql`
      SELECT score_history FROM leads WHERE id = ${leadId}::uuid AND account_id = ${accountId}::uuid
    `)
    history = rows[0]?.score_history ?? null
  } catch {
    // migration 242 not applied yet: no arrow
  }
  const row: LeadScoreRow = { ...base, score_history: history }
  const [ladder, stages, overdue, wins] = await Promise.all([
    scoreOptions(accountId),
    base.contact_id ? stagesFor(accountId, [base.contact_id], now) : Promise.resolve(new Map<string, StageFacts>()),
    overdueFor(accountId, [leadId], now),
    loadWinStats(accountId, now),
  ])
  const pts = leadPoints(inputOf(row, ladder, base.contact_id ? stages.get(base.contact_id) : undefined, overdue.get(leadId) ?? 0, wins), now)
  if (!pts) return null
  const weekAgo = scoreWeekAgo(readHistory(history), dayKey(now, tz))
  return {
    points: pts.points,
    reasons: pts.reasons,
    trend: trendOf(pts.points, weekAgo),
    weekAgo,
    goingQuiet: goingCold({ points: pts, lastCustomerAt: base.last_customer_at }, now),
  }
}

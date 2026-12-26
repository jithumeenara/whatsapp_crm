/**
 * Step 4b: the Practice report. Suggest records what Assist / Autopilot would
 * have done (practice_* rows, step 4a); this compares each with what the team
 * actually did, so the owner can see whether the AI is ready for more.
 *
 * `summarise` is pure (tested); `loadPracticeRows` reads the last 30 days with
 * one query per measure, every one scoped to the account. Nothing here writes.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const PRACTICE_DAYS = 30
const HOUR = 3_600_000
/** How long the team gets before "the AI would have done it, the team did not" counts. */
export const FOLLOW_UP_WINDOW_MS = 48 * HOUR
export const QUICK_MS = HOUR
const SAMPLE_TEXT = 300
const SAMPLES = 5
const ROWS = 500

export interface TimedRow { at: Date; teamAt: Date | null }
export interface DraftRow { at: Date; text: string | null; wouldSend: boolean; teamAt: Date | null; teamText: string | null }
export interface ScoreRow { score: string; outcome: 'won' | 'lost' | 'open' }
export interface PracticeRows {
  assign: TimedRow[]
  followUp: TimedRow[]
  waiting: TimedRow[]
  drafts: DraftRow[]
  scores: ScoreRow[]
}

/** "The AI would have done it now; when did the team?" */
export interface SpeedMeasure {
  /** Times the AI would have acted. */
  total: number
  /** The team did it too (any time after). */
  done: number
  /** …within the hour. */
  quick: number
  /** Median minutes the team took, of those done; null when none. */
  medianMinutes: number | null
  /** Too new to judge (under the hour) and not done yet. */
  pending: number
}
/** "The AI would have followed up; did the team within 48 hours?" */
export interface WindowMeasure { total: number; done: number; pending: number }
export interface DraftMeasure extends WindowMeasure {
  /** Messages the AI wrote (a rating was due, so the text rode on that call). */
  written: number
  /** …that Autopilot's limits would have let go out. */
  wouldSend: number
  samples: Array<{ at: string; ai: string; team: string | null }>
}
export interface PracticeReport {
  days: number
  /** When the first practice row in the period was written; null = nothing practised yet. */
  since: string | null
  assign: SpeedMeasure
  followUp: WindowMeasure
  waiting: SpeedMeasure
  drafts: DraftMeasure
  /** Per rating the AI gave: how many leads, and how they ended. */
  scores: Array<{ score: string; leads: number; won: number; lost: number }>
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

function speed(rows: TimedRow[], now: Date): SpeedMeasure {
  const took: number[] = []
  let quick = 0
  let pending = 0
  for (const r of rows) {
    if (r.teamAt && r.teamAt.getTime() >= r.at.getTime()) {
      const ms = r.teamAt.getTime() - r.at.getTime()
      took.push(ms / 60_000)
      if (ms <= QUICK_MS) quick++
    } else if (now.getTime() - r.at.getTime() < QUICK_MS) {
      pending++
    }
  }
  const m = median(took)
  return { total: rows.length, done: took.length, quick, medianMinutes: m === null ? null : Math.round(m), pending }
}

/** Within 48 hours of the practice row; a row younger than that with nothing done yet is pending. */
function inWindow(at: Date, teamAt: Date | null, now: Date): 'done' | 'pending' | 'missed' {
  if (teamAt && teamAt.getTime() >= at.getTime() && teamAt.getTime() - at.getTime() <= FOLLOW_UP_WINDOW_MS) return 'done'
  return now.getTime() - at.getTime() < FOLLOW_UP_WINDOW_MS ? 'pending' : 'missed'
}

function windowed(rows: TimedRow[], now: Date): WindowMeasure {
  let done = 0
  let pending = 0
  for (const r of rows) {
    const v = inWindow(r.at, r.teamAt, now)
    if (v === 'done') done++
    else if (v === 'pending') pending++
  }
  return { total: rows.length, done, pending }
}

export function summarise(rows: PracticeRows, now: Date, days = PRACTICE_DAYS): PracticeReport {
  const all = [...rows.assign, ...rows.followUp, ...rows.waiting, ...rows.drafts].map((r) => r.at.getTime())
  const since = all.length ? new Date(Math.min(...all)).toISOString() : null

  const d = windowed(rows.drafts, now)
  const written = rows.drafts.filter((r) => r.text)
  const samples = [...written]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, SAMPLES)
    .map((r) => ({
      at: r.at.toISOString(),
      ai: cut(r.text ?? '', SAMPLE_TEXT),
      team: r.teamText && inWindow(r.at, r.teamAt, now) === 'done' ? cut(r.teamText, SAMPLE_TEXT) : null,
    }))

  const byScore = new Map<string, { score: string; leads: number; won: number; lost: number }>()
  for (const s of rows.scores) {
    const e = byScore.get(s.score) ?? { score: s.score, leads: 0, won: 0, lost: 0 }
    e.leads++
    if (s.outcome === 'won') e.won++
    if (s.outcome === 'lost') e.lost++
    byScore.set(s.score, e)
  }
  const order = ['hot', 'warm', 'cold']
  const scores = [...byScore.values()].sort((a, b) => order.indexOf(a.score) - order.indexOf(b.score))

  return {
    days,
    since,
    assign: speed(rows.assign, now),
    followUp: windowed(rows.followUp, now),
    waiting: speed(rows.waiting, now),
    drafts: { ...d, written: written.length, wouldSend: rows.drafts.filter((r) => r.wouldSend).length, samples },
    scores,
  }
}

/** Only what a person on the team typed and that went out: not the AI, not a chatbot, not an API key, not a failed send. */
const STAFF_MESSAGE = Prisma.sql`m.sender_type = 'agent' AND m.sender_id IS NOT NULL AND m.bot_source IS NULL AND m.status <> 'failed' AND m.deleted_at IS NULL`

export async function loadPracticeRows(accountId: string, now: Date, days = PRACTICE_DAYS): Promise<PracticeRows> {
  const since = new Date(now.getTime() - days * 24 * HOUR)
  const windowSec = Math.round(FOLLOW_UP_WINDOW_MS / 1000)
  // The first practice row per lead in the period: the moment the AI would first have acted.
  const first = (action: string, extra: Prisma.Sql = Prisma.empty) => Prisma.sql`
    SELECT DISTINCT ON (a.lead_id) a.lead_id, a.created_at
    FROM lead_agent_actions a
    WHERE a.account_id = ${accountId}::uuid AND a.action = ${action} AND a.lead_id IS NOT NULL
      AND a.created_at >= ${since} ${extra}
    ORDER BY a.lead_id, a.created_at
    LIMIT ${ROWS}::int`

  const [assign, followUp, waiting, drafts, scores] = await Promise.all([
    // Assigned by anyone after the AI would have done it. claimed_at is stamped on every assignment path but moves
    // on a later reassignment, so the earliest recorded assignment event counts too (LEAST skips NULLs).
    prisma.$queryRaw<Array<{ at: Date; team_at: Date | null }>>(Prisma.sql`
      SELECT p.created_at AS at, LEAST(
        CASE WHEN l.claimed_at >= p.created_at THEN l.claimed_at END,
        (SELECT min(e.created_at) FROM assignment_events e
          WHERE e.account_id = ${accountId}::uuid AND e.record_type = 'lead' AND e.record_id = p.lead_id
            AND e.new_user_id IS NOT NULL AND e.created_at >= p.created_at)
      ) AS team_at
      FROM (${first('practice_assign')}) p
      JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid`),
    // A follow-up set, or a message from the team, after the AI would have set one.
    prisma.$queryRaw<Array<{ at: Date; team_at: Date | null }>>(Prisma.sql`
      SELECT p.created_at AS at, LEAST(
        (SELECT min(f.created_at) FROM follow_ups f
          WHERE f.account_id = ${accountId}::uuid AND f.lead_id = p.lead_id AND f.created_at >= p.created_at),
        (SELECT min(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND ${STAFF_MESSAGE} AND m.created_at >= p.created_at)
      ) AS team_at
      FROM (${first('practice_follow_up')}) p
      JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid`),
    // A customer waiting for a person: when did a person reply?
    prisma.$queryRaw<Array<{ at: Date; team_at: Date | null }>>(Prisma.sql`
      SELECT p.created_at AS at,
        (SELECT min(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND ${STAFF_MESSAGE} AND m.created_at >= p.created_at) AS team_at
      FROM (${first('practice_nudge', Prisma.sql`AND a.payload->>'topic' = 'waiting'`)}) p
      JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid`),
    // Every practice message (one per lead per day) and the team's first message after it, within 48 hours.
    prisma.$queryRaw<Array<{ at: Date; text: string | null; would_send: boolean | null; team_at: Date | null; team_text: string | null }>>(Prisma.sql`
      SELECT a.created_at AS at, a.payload->>'text' AS text, (a.payload->>'would_send')::boolean AS would_send,
             t.created_at AS team_at, t.team_text
      FROM lead_agent_actions a
      JOIN leads l ON l.id = a.lead_id AND l.account_id = ${accountId}::uuid
      LEFT JOIN LATERAL (
        SELECT m.created_at, COALESCE(NULLIF(btrim(m.content_text), ''), '(' || m.content_type || ')') AS team_text
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND ${STAFF_MESSAGE}
          AND m.created_at >= a.created_at AND m.created_at <= a.created_at + make_interval(secs => ${windowSec}::int)
        ORDER BY m.created_at LIMIT 1
      ) t ON true
      WHERE a.account_id = ${accountId}::uuid AND a.action = 'practice_draft' AND a.status = 'suggested' AND a.created_at >= ${since}
      ORDER BY a.created_at DESC
      LIMIT ${ROWS}::int`),
    // The AI's latest rating per lead (Suggest logs it as a suggestion) and how the lead ended.
    prisma.$queryRaw<Array<{ score: string | null; won: boolean; lost: boolean }>>(Prisma.sql`
      SELECT q.score, l.converted_at IS NOT NULL AS won, l.lost_at IS NOT NULL AS lost
      FROM (
        SELECT DISTINCT ON (a.lead_id) a.lead_id, a.payload->>'score' AS score
        FROM lead_agent_actions a
        WHERE a.account_id = ${accountId}::uuid AND a.action = 'qualify' AND a.status = 'suggested'
          AND a.lead_id IS NOT NULL AND a.created_at >= ${since}
        ORDER BY a.lead_id, a.created_at DESC
        LIMIT ${ROWS}::int
      ) q
      JOIN leads l ON l.id = q.lead_id AND l.account_id = ${accountId}::uuid`),
  ])

  return {
    assign: assign.map((r) => ({ at: r.at, teamAt: r.team_at })),
    followUp: followUp.map((r) => ({ at: r.at, teamAt: r.team_at })),
    waiting: waiting.map((r) => ({ at: r.at, teamAt: r.team_at })),
    drafts: drafts.map((r) => ({ at: r.at, text: r.text || null, wouldSend: r.would_send === true, teamAt: r.team_at, teamText: r.team_text || null })),
    scores: scores
      .filter((r): r is { score: string; won: boolean; lost: boolean } => r.score === 'hot' || r.score === 'warm' || r.score === 'cold')
      .map((r) => ({ score: r.score, outcome: r.won ? 'won' : r.lost ? 'lost' : 'open' })),
  }
}

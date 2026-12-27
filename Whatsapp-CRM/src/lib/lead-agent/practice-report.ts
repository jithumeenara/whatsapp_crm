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
/** Rows read per measure (newest first); the report says when it hit this. */
const ROWS = 2000

export interface TimedRow {
  at: Date
  teamAt: Date | null
  /** Assign only: an automatic rule assigned it first, so it is not the team. */
  auto?: boolean
  /** Waiting only: when the AI would have nudged (it notices only after a wait). "Within the hour" and
   *  "pending" count from here; the wait itself (the median) counts from `at`, the customer's message. */
  noticeAt?: Date
}
export interface DraftRow { at: Date; text: string | null; wouldSend: boolean; teamAt: Date | null; teamText: string | null }
export interface ScoreRow { score: string; outcome: 'won' | 'lost' | 'open' }
export interface PracticeRows {
  assign: TimedRow[]
  followUp: TimedRow[]
  waiting: TimedRow[]
  drafts: DraftRow[]
  scores: ScoreRow[]
  /** The first practice row ever (not only in the window): how long Suggest has been practising. */
  firstAt?: Date | null
  /** A measure hit the row cap: the newest rows are shown. */
  truncated?: boolean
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
  /** The first practice row ever; null = never practised. */
  practisingSince: string | null
  assign: SpeedMeasure & { /** Assigned by an automatic rule before any person: left out of the measure. */ auto: number }
  truncated: boolean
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
    const from = (r.noticeAt ?? r.at).getTime()
    if (r.teamAt && r.teamAt.getTime() >= r.at.getTime()) {
      took.push((r.teamAt.getTime() - r.at.getTime()) / 60_000)
      if (r.teamAt.getTime() - from <= QUICK_MS) quick++
    } else if (now.getTime() - from < QUICK_MS) {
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
    practisingSince: rows.firstAt ? rows.firstAt.toISOString() : since,
    assign: { ...speed(rows.assign.filter((r) => !r.auto), now), auto: rows.assign.filter((r) => r.auto).length },
    truncated: rows.truncated === true,
    followUp: windowed(rows.followUp, now),
    waiting: speed(rows.waiting, now),
    drafts: { ...d, written: written.length, wouldSend: rows.drafts.filter((r) => r.wouldSend).length, samples },
    scores,
  }
}

/**
 * Only what a person on the team wrote and that went out: typed in the app (no bot_source - not the AI, a chatbot
 * or an API key) or from a phone app (Instagram / Messenger 'native_app', WhatsApp Business 'phone_app' and its imported
 * history); never a broadcast, a failed send or a
 * deleted message.
 */
export const STAFF_MESSAGE = Prisma.sql`m.sender_type = 'agent' AND ((m.sender_id IS NOT NULL AND m.bot_source IS NULL) OR m.bot_source IN ('native_app', 'phone_app', 'phone_app_history')) AND m.broadcast_id IS NULL AND m.status <> 'failed' AND m.deleted_at IS NULL`

export async function loadPracticeRows(accountId: string, now: Date, days = PRACTICE_DAYS): Promise<PracticeRows> {
  const since = new Date(now.getTime() - days * 24 * HOUR)
  const windowSec = Math.round(FOLLOW_UP_WINDOW_MS / 1000)
  // The first practice row per lead in the period (the moment the AI would first have acted), newest leads kept.
  const first = (action: string, extra: Prisma.Sql = Prisma.empty) => Prisma.sql`
    SELECT * FROM (
      SELECT DISTINCT ON (a.lead_id) a.lead_id, a.created_at
      FROM lead_agent_actions a
      WHERE a.account_id = ${accountId}::uuid AND a.action = ${action} AND a.lead_id IS NOT NULL
        AND a.created_at >= ${since} ${extra}
      ORDER BY a.lead_id, a.created_at
    ) x
    ORDER BY x.created_at DESC
    LIMIT ${ROWS}::int`
  // A person on the team wrote to this lead's contact after the given moment.
  const staffAfter = (after: Prisma.Sql) => Prisma.sql`
    (SELECT min(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND ${STAFF_MESSAGE} AND m.created_at >= ${after})`

  const [assign, followUp, waiting, drafts, scores, firstEver] = await Promise.all([
    // Assigned after the AI would have done it. A person's assignment: claimed_at (stamped on every path, but it
    // moves on a later reassignment) or the first assignment event made by a person (LEAST skips NULLs).
    // An automatic rule that got there first is not the team: those leads are counted apart.
    prisma.$queryRaw<Array<{ at: Date; team_at: Date | null; auto: boolean }>>(Prisma.sql`
      SELECT p.created_at AS at, w.team_at,
        (w.auto_at IS NOT NULL AND (w.team_at IS NULL OR w.auto_at <= w.team_at + interval '5 seconds')) AS auto
      FROM (${first('practice_assign')}) p
      JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid
      CROSS JOIN LATERAL (
        SELECT LEAST(
          CASE WHEN l.claimed_at >= p.created_at THEN l.claimed_at END,
          (SELECT min(e.created_at) FROM assignment_events e
            WHERE e.account_id = ${accountId}::uuid AND e.record_type = 'lead' AND e.record_id = p.lead_id
              AND e.new_user_id IS NOT NULL AND e.actor_user_id IS NOT NULL AND e.created_at >= p.created_at)
        ) AS team_at,
        (SELECT min(e.created_at) FROM assignment_events e
          WHERE e.account_id = ${accountId}::uuid AND e.record_type = 'lead' AND e.record_id = p.lead_id
            AND e.new_user_id IS NOT NULL AND e.actor_user_id IS NULL AND e.created_at >= p.created_at) AS auto_at
      ) w`),
    // The AI would have planned a follow-up: did a person contact the customer? (A follow-up row cannot tell a
    // person from the AI or a chatbot, so only a person's message counts.)
    prisma.$queryRaw<Array<{ at: Date; team_at: Date | null }>>(Prisma.sql`
      SELECT p.created_at AS at, ${staffAfter(Prisma.sql`p.created_at`)} AS team_at
      FROM (${first('practice_follow_up')}) p
      JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid`),
    // A customer waiting for a person: timed from the customer's own last message before the AI noticed
    // (the AI notices only after a wait), to a person's reply.
    prisma.$queryRaw<Array<{ at: Date; notice_at: Date; team_at: Date | null }>>(Prisma.sql`
      SELECT q.at, q.notice_at, ${staffAfter(Prisma.sql`q.at`)} AS team_at
      FROM (
        SELECT p.lead_id, COALESCE(
          (SELECT max(m.created_at) FROM messages m JOIN conversations c ON c.id = m.conversation_id
            WHERE c.account_id = ${accountId}::uuid AND c.contact_id = l.contact_id AND m.sender_type = 'customer'
              AND m.deleted_at IS NULL AND m.created_at <= p.created_at),
          p.created_at) AS at, p.created_at AS notice_at, l.contact_id
        FROM (${first('practice_nudge', Prisma.sql`AND a.payload->>'topic' = 'waiting'`)}) p
        JOIN leads l ON l.id = p.lead_id AND l.account_id = ${accountId}::uuid
      ) q
      JOIN leads l ON l.id = q.lead_id AND l.account_id = ${accountId}::uuid`),
    // Every finished practice message (one per lead per day) and a person's first message after it, within 48 hours.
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
      WHERE a.account_id = ${accountId}::uuid AND a.action = 'practice_draft' AND a.status = 'suggested'
        AND a.payload->>'would_send' IS NOT NULL AND a.created_at >= ${since}
      ORDER BY a.created_at DESC
      LIMIT ${ROWS}::int`),
    // The AI's FIRST rating per lead in the period (the fair test of a prediction) and how the lead ended after it.
    prisma.$queryRaw<Array<{ score: string | null; won: boolean; lost: boolean }>>(Prisma.sql`
      SELECT q.score, COALESCE(l.converted_at >= q.created_at, false) AS won, COALESCE(l.lost_at >= q.created_at, false) AS lost
      FROM (
        SELECT * FROM (
          SELECT DISTINCT ON (a.lead_id) a.lead_id, a.created_at, a.payload->>'score' AS score
          FROM lead_agent_actions a
          WHERE a.account_id = ${accountId}::uuid AND a.action = 'qualify' AND a.status = 'suggested'
            AND a.lead_id IS NOT NULL AND a.created_at >= ${since}
          ORDER BY a.lead_id, a.created_at
        ) x
        ORDER BY x.created_at DESC
        LIMIT ${ROWS}::int
      ) q
      JOIN leads l ON l.id = q.lead_id AND l.account_id = ${accountId}::uuid`),
    // How long Suggest has been practising. Practice rows are only ever 'suggested' or 'skipped', so the status
    // filter lets the (account_id, status, created_at) index answer it.
    prisma.$queryRaw<Array<{ first_at: Date | null }>>(Prisma.sql`
      SELECT min(a.created_at) AS first_at FROM lead_agent_actions a
      WHERE a.account_id = ${accountId}::uuid AND a.status IN ('suggested', 'skipped')
        AND a.action IN ('practice_assign', 'practice_follow_up', 'practice_nudge', 'practice_draft')`),
  ])

  return {
    firstAt: firstEver[0]?.first_at ?? null,
    truncated: [assign, followUp, waiting, drafts, scores].some((x) => x.length >= ROWS),
    assign: assign.map((r) => ({ at: r.at, teamAt: r.team_at, auto: r.auto === true })),
    followUp: followUp.map((r) => ({ at: r.at, teamAt: r.team_at })),
    waiting: waiting.map((r) => ({ at: r.at, noticeAt: r.notice_at, teamAt: r.team_at })),
    drafts: drafts.map((r) => ({ at: r.at, text: r.text || null, wouldSend: r.would_send === true, teamAt: r.team_at, teamText: r.team_text || null })),
    scores: scores
      .filter((r): r is { score: string; won: boolean; lost: boolean } => r.score === 'hot' || r.score === 'warm' || r.score === 'cold')
      .map((r) => ({ score: r.score, outcome: r.won ? 'won' : r.lost ? 'lost' : 'open' })),
  }
}

/** At least this many days of practice, and this many practised actions, before "ready for Assist" is said. */
export const READY_DAYS = 30
export const READY_MIN_ACTIONS = 20

export type Readiness =
  | { ready: false; why: 'none' | 'too_soon' | 'too_few' | 'covered'; daysPractised: number; daysLeft: number }
  | {
      ready: true
      daysPractised: number
      /** What Assist would have done that the team did late (after the hour) or not at all. */
      gains: { slowAssign: number; slowReply: number; missedFollowUp: number }
    }

/** Step 4c: whether the practice so far is long and wide enough to suggest Assist. Pure. */
export function readiness(r: PracticeReport, now: Date): Readiness {
  const start = r.practisingSince ?? r.since
  const daysPractised = start ? Math.max(0, Math.floor((now.getTime() - new Date(start).getTime()) / (24 * HOUR))) : 0
  const daysLeft = Math.max(0, READY_DAYS - daysPractised)
  if (!start) return { ready: false, why: 'none', daysPractised: 0, daysLeft: READY_DAYS }
  if (daysPractised < READY_DAYS) return { ready: false, why: 'too_soon', daysPractised, daysLeft }
  const actions = r.assign.total + r.waiting.total + r.followUp.total + r.drafts.total
  if (actions < READY_MIN_ACTIONS) return { ready: false, why: 'too_few', daysPractised, daysLeft: 0 }
  const gains = {
    slowAssign: Math.max(0, r.assign.total - r.assign.quick - r.assign.pending),
    slowReply: Math.max(0, r.waiting.total - r.waiting.quick - r.waiting.pending),
    missedFollowUp: Math.max(0, r.followUp.total - r.followUp.done - r.followUp.pending),
  }
  // Nothing Assist would have added: the team already does it in time, so there is no case for switching.
  if (gains.slowAssign + gains.slowReply + gains.missedFollowUp === 0) return { ready: false, why: 'covered', daysPractised, daysLeft: 0 }
  return { ready: true, daysPractised, gains }
}

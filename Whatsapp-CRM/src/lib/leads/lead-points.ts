/**
 * Lead AI step 2: an explainable 0–100 score for an open lead.
 *
 * Plain arithmetic over facts the app already holds — no AI call, nothing
 * to switch on. Every point comes with a short reason, so a colleague can
 * see exactly why a lead sits at 72 and what would move it:
 *
 *   - the rating a person or the Lead AI set (the account's own ladder,
 *     so renamed or extra levels still work);
 *   - the latest chat reading (conversation-intelligence S5): its stage and
 *     the buying signals checked against the customer's own words;
 *   - lead quality, status and the last call outcome;
 *   - how long the CUSTOMER has been quiet (last_customer_at — our own
 *     activity does not make a lead warmer);
 *   - a follow-up that is overdue;
 *   - (step 6a) how often leads from the same source or ad won here, ±10.
 *
 * The weights live here and nowhere else, on purpose: no settings page.
 * A business steers the result through its "Hot lead rules", which the
 * Lead AI already uses when it sets the rating.
 *
 * Pure — no database. Closed, won and lost leads have no score (null).
 */
import type { Signal, Stage } from '@/lib/ai/temperature'
import { quietDays } from './score-decay'

export interface PointsReason {
  /** Signed: +15, -20. */
  points: number
  /** Plain words for a colleague. */
  text: string
}

export interface LeadPoints {
  points: number
  reasons: PointsReason[]
  /** The score with the customer's silence left out: how good the lead was while they were talking. */
  beforeSilence: number
}

export interface PointsInput {
  status: string
  won: boolean
  lost: boolean
  /** The rating on the lead (a person's or the Lead AI's). */
  score: string
  /** This account's levels, hottest first. */
  ladder: string[]
  leadQuality?: string | null
  callOutcome?: string | null
  /** 'not_enquiry' when the assistant judged the chat was never an enquiry. */
  aiVerdict?: string | null
  lastCustomerAt?: Date | string | null
  /** Pending follow-ups that are already past due. */
  overdueFollowUps?: number
  /** The newest S5 chat reading for this customer, if any. */
  stage?: { stage: Stage; signals: readonly Signal[] } | null
  /** Step 6a: what this business's own won and lost leads say about this lead's source or ad (win-lift.ts). */
  learned?: PointsReason | null
}

/** Where a lead starts before anything else is counted. */
export const BASE = 30
/** Points for the rating: the hottest level gets the most, the coldest none. */
export const RATING_MAX = 25

const STAGE_POINTS: Record<Stage, { points: number; text: string }> = {
  enquiry: { points: 0, text: '' },
  interested: { points: 5, text: 'Chat reading: interested' },
  qualified: { points: 10, text: 'Chat reading: qualified' },
  hot: { points: 15, text: 'Chat reading: ready to go ahead' },
  not_interested: { points: -25, text: 'Chat reading: not interested' },
}

const SIGNAL_POINTS: Record<Signal, { points: number; text: string }> = {
  asked_price: { points: 5, text: 'Asked about the price' },
  asked_availability: { points: 5, text: 'Asked about availability' },
  gave_timeline: { points: 8, text: 'Said when they want it' },
  asked_how_to_proceed: { points: 10, text: 'Asked how to go ahead' },
  gave_details: { points: 3, text: 'Shared their details' },
  compared_options: { points: 3, text: 'Compared options' },
  raised_objection: { points: -5, text: 'Raised a doubt or objection' },
  said_no: { points: -15, text: 'Said no' },
}
/** Signals together never outweigh everything else. */
export const SIGNALS_CAP = 20

const QUALITY_POINTS: Record<string, { points: number; text: string }> = {
  qualified: { points: 10, text: 'Marked qualified' },
  not_qualified: { points: -25, text: 'Marked not qualified' },
  wrong_enquiry: { points: -40, text: 'Marked wrong enquiry' },
}

const STATUS_POINTS: Record<string, { points: number; text: string }> = {
  appointment_fixed: { points: 15, text: 'Appointment fixed' },
  visited: { points: 15, text: 'Has visited' },
  open: { points: 5, text: 'Spoken to, being worked' },
}

const CALL_POINTS: Record<string, { points: number; text: string }> = {
  invalid_number: { points: -30, text: 'Last call: invalid number' },
  switched_off: { points: -5, text: 'Last call: switched off' },
  out_of_coverage: { points: -5, text: 'Last call: out of coverage' },
  busy: { points: -3, text: 'Last call: busy' },
}

/** Customer silence: [from days, points]. Checked top-down. */
export const QUIET_POINTS: Array<{ fromDays: number; points: number }> = [
  { fromDays: 30, points: -30 },
  { fromDays: 14, points: -20 },
  { fromDays: 7, points: -10 },
  { fromDays: 3, points: 0 },
  { fromDays: 0, points: 10 },
]

function quietText(days: number): string {
  if (days === 0) return 'Customer wrote today'
  if (days < 3) return `Customer wrote ${days === 1 ? 'yesterday' : `${days} days ago`}`
  return `Customer quiet for ${days} days`
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)))
}

export function leadPoints(input: PointsInput, now: Date = new Date()): LeadPoints | null {
  if (input.won || input.lost || input.status === 'closed') return null
  const reasons: PointsReason[] = []
  const add = (points: number, text: string) => {
    if (points !== 0 && text) reasons.push({ points, text })
  }

  // The rating, on this account's own ladder.
  const ladder = input.ladder.map((l) => l.trim()).filter(Boolean)
  const at = ladder.findIndex((l) => l.toLowerCase() === input.score.trim().toLowerCase())
  if (at !== -1 && ladder.length >= 2) {
    const pts = Math.round((RATING_MAX * (ladder.length - 1 - at)) / (ladder.length - 1))
    add(pts, `Rated ${ladder[at]}`)
  }

  if (input.aiVerdict === 'not_enquiry') add(-30, 'Assistant: not an enquiry')

  const stage = input.stage
  if (stage) {
    const s = STAGE_POINTS[stage.stage]
    if (s) add(s.points, s.text)
    let sum = 0
    const seen = new Set<Signal>()
    for (const sig of stage.signals) {
      const p = SIGNAL_POINTS[sig]
      if (!p || seen.has(sig)) continue
      seen.add(sig)
      // Positive signals share one cap; negative ones always count in full.
      if (p.points > 0) {
        const room = SIGNALS_CAP - sum
        if (room <= 0) continue
        const pts = Math.min(p.points, room)
        sum += pts
        add(pts, p.text)
      } else {
        add(p.points, p.text)
      }
    }
  }

  const q = input.leadQuality ? QUALITY_POINTS[input.leadQuality] : undefined
  if (q) add(q.points, q.text)
  const st = STATUS_POINTS[input.status]
  if (st) add(st.points, st.text)
  const call = input.callOutcome ? CALL_POINTS[input.callOutcome] : undefined
  if (call) add(call.points, call.text)

  let silence = 0
  const days = quietDays(input.lastCustomerAt, now)
  if (days !== null) {
    const rule = QUIET_POINTS.find((r) => days >= r.fromDays)
    if (rule) {
      add(rule.points, quietText(days))
      silence = rule.points
    }
  }

  // Step 6a: learned from this business's own results, never more than ±10.
  if (input.learned && Number.isFinite(input.learned.points)) add(Math.max(-10, Math.min(10, Math.round(input.learned.points))), input.learned.text)

  const overdue = input.overdueFollowUps ?? 0
  if (overdue > 0) add(-5, overdue === 1 ? 'A follow-up is overdue' : `${overdue} follow-ups are overdue`)

  const total = BASE + reasons.reduce((n, r) => n + r.points, 0)
  // Biggest effect first, so the top line is the one that matters most.
  reasons.sort((a, b) => Math.abs(b.points) - Math.abs(a.points))
  return { points: clamp(total), reasons, beforeSilence: clamp(total - silence) }
}

/** Score at or above this, with the customer this quiet, earns one warning to the lead's owner. */
export const COLD_WARN_POINTS = 60
export const COLD_WARN_DAYS = 7

/**
 * A good lead whose customer has gone quiet: warned between 7 and 29 days of
 * silence, before the rating itself fades (score-decay starts at 30 days).
 * "Good" is judged with the silence left out, because the silence is the
 * very thing being warned about.
 */
export function goingCold(args: { points: LeadPoints | null; lastCustomerAt?: Date | string | null }, now: Date = new Date()): { quietDays: number } | null {
  const days = quietDays(args.lastCustomerAt, now)
  if (days === null || days < COLD_WARN_DAYS || days >= 30) return null
  if (!args.points || args.points.beforeSilence < COLD_WARN_POINTS) return null
  return { quietDays: days }
}

/** One score per business day, newest last (leads.score_history). */
export interface HistoryEntry {
  d: string
  p: number
}
export const HISTORY_DAYS = 8

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Whatever is stored, read safely: bad entries are dropped, order fixed. */
export function readHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const out: HistoryEntry[] = []
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue
    const { d, p } = e as Record<string, unknown>
    if (typeof d !== 'string' || !DAY_RE.test(d) || typeof p !== 'number' || !Number.isFinite(p)) continue
    out.push({ d, p: clamp(p) })
  }
  out.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0))
  return out.slice(-HISTORY_DAYS)
}

/** Today's score replaces today's entry (or is added); only the last 8 days are kept. */
export function pushHistory(history: HistoryEntry[], day: string, points: number): HistoryEntry[] {
  const rest = history.filter((e) => e.d !== day)
  return [...rest, { d: day, p: clamp(points) }].sort((a, b) => (a.d < b.d ? -1 : 1)).slice(-HISTORY_DAYS)
}

/**
 * The score about a week before `day`: the newest entry at least 5 days
 * older (so a lead scored only yesterday has no arrow yet).
 */
export function scoreWeekAgo(history: HistoryEntry[], day: string): number | null {
  const limit = Date.parse(`${day}T00:00:00Z`) - 5 * 86_400_000
  if (!Number.isFinite(limit)) return null
  let best: HistoryEntry | null = null
  for (const e of history) {
    const t = Date.parse(`${e.d}T00:00:00Z`)
    if (t <= limit && (!best || e.d > best.d)) best = e
  }
  return best ? best.p : null
}

/** Up, down or level against the score a week ago; null when there is nothing to compare. */
export function trendOf(now: number | null, weekAgo: number | null): 'up' | 'down' | 'level' | null {
  if (now === null || weekAgo === null) return null
  if (now - weekAgo >= 5) return 'up'
  if (weekAgo - now >= 5) return 'down'
  return 'level'
}

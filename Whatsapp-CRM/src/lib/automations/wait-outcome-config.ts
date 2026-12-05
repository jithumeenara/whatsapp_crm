/* Pure parts of the "wait for outcome" step (no database): shared by the
 * browser builder and the server. findOutcome lives in wait-outcome.ts. */

// ------------------------------------------------------------
// "Wait for outcome" step: wait until something real happens (a reply, a
// payment, a registration, a booking) for up to N hours / days, then take
// the 'yes' branch (it happened in time) or the 'no' branch (time ran out).
//
// Stored like a condition: children carry branch = 'yes' | 'no'. While it
// waits, the run is one automation_pending_executions row whose context
// holds { step_id, started_at, deadline, outcomes } (no new column), and
// the existing cron route re-checks it every few minutes.
//
// Left out on purpose: "message read". A message row has no read time
// (only a status that moves to 'read'), Telegram sends no read receipts at
// all, and the message that matters is usually the one sent a moment before
// this step started — so "read since the step started" cannot be told
// apart from "read before". Add it when messages get a read_at column.
// ------------------------------------------------------------

export const WAIT_OUTCOMES = ['replied', 'paid', 'registered', 'booked'] as const
export type WaitOutcome = (typeof WAIT_OUTCOMES)[number]

export const WAIT_OUTCOME_LABELS: Record<WaitOutcome, string> = {
  replied: 'They reply',
  paid: 'They pay',
  registered: 'They register',
  booked: 'They book an appointment',
}

export const WAIT_OUTCOME_HINTS: Record<WaitOutcome, string> = {
  replied: 'A message from them, on any channel.',
  paid: 'A payment for them is marked completed (in-chat UPI or a payment link).',
  registered: 'Their lead is marked won, or a Data Store record is saved for them.',
  booked: 'The assistant books them into the connected Google Calendar.',
}

export const WAIT_OUTCOME_MIN_MS = 3_600_000
export const WAIT_OUTCOME_MAX_MS = 30 * 86_400_000

/** The note the assistant writes on the follow-up of a calendar booking
 *  (src/lib/google/calendar.ts bookAppointment). */
export const BOOKING_NOTE_MARK = 'Booked by the assistant'

export interface WaitOutcomeConfig {
  outcomes: WaitOutcome[]
  amount: number
  unit: 'hours' | 'days'
}

/** What a waiting run remembers (kept in the pending row's context). */
export interface WaitOutcomeState {
  step_id: string
  started_at: string
  deadline: string
  outcomes: WaitOutcome[]
}

export function isWaitOutcome(v: unknown): v is WaitOutcome {
  return typeof v === 'string' && (WAIT_OUTCOMES as readonly string[]).includes(v)
}

export function waitOutcomeDurationMs(config: unknown): number | null {
  const c = (config ?? {}) as { amount?: unknown; unit?: unknown }
  if (typeof c.amount !== 'number' || !Number.isFinite(c.amount) || c.amount <= 0) return null
  if (c.unit !== 'hours' && c.unit !== 'days') return null
  return c.amount * (c.unit === 'days' ? 86_400_000 : 3_600_000)
}

/** The known outcomes of a config, in the order the step lists them, no repeats. */
export function readWaitOutcomes(config: unknown): WaitOutcome[] {
  const raw = (config as { outcomes?: unknown } | null | undefined)?.outcomes
  if (!Array.isArray(raw)) return []
  return WAIT_OUTCOMES.filter((o) => raw.includes(o))
}

/** Why a config cannot be saved, or null when it is fine. Plain words. */
export function waitOutcomeProblem(config: unknown): string | null {
  const raw = (config as { outcomes?: unknown } | null | undefined)?.outcomes
  if (!Array.isArray(raw) || raw.length === 0) return 'choose at least one thing to wait for'
  if (!raw.every(isWaitOutcome)) return 'one of the things to wait for is not known'
  const ms = waitOutcomeDurationMs(config)
  if (ms === null) return 'set how long to wait, in hours or days'
  if (ms < WAIT_OUTCOME_MIN_MS) return 'wait for at least 1 hour'
  if (ms > WAIT_OUTCOME_MAX_MS) return 'wait for at most 30 days'
  return null
}

/** How often a waiting run is looked at again: a twentieth of the wait,
 *  between 2 and 15 minutes. Bounds the checks a long wait costs. */
export function waitOutcomePollMs(totalMs: number): number {
  return Math.min(15 * 60_000, Math.max(2 * 60_000, Math.round(totalMs / 20)))
}

export function readWaitOutcomeState(context: unknown): WaitOutcomeState | null {
  const s = (context as { wait_outcome?: unknown } | null | undefined)?.wait_outcome
  if (!s || typeof s !== 'object') return null
  const o = s as Partial<WaitOutcomeState>
  if (typeof o.step_id !== 'string' || typeof o.started_at !== 'string' || typeof o.deadline !== 'string') return null
  if (!Number.isFinite(Date.parse(o.started_at)) || !Number.isFinite(Date.parse(o.deadline))) return null
  const outcomes = readWaitOutcomes({ outcomes: o.outcomes })
  if (outcomes.length === 0) return null
  return { step_id: o.step_id, started_at: o.started_at, deadline: o.deadline, outcomes }
}


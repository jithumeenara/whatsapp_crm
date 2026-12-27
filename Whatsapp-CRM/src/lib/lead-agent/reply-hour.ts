/**
 * Lead AI step 6e: the hour each customer usually writes.
 *
 * From the customer's own messages of the last LOOK_BACK_DAYS days, in the
 * business time zone, one per day and hour (ten messages in one minute are
 * one sign, not ten). Needs MIN_SAMPLES; the busiest three-hour stretch must
 * hold at least MIN_SHARE of them and MIN_IN_STRETCH in all, else the customer writes at any time and
 * nothing is said. Used for:
 *  - a new follow-up: due tomorrow at that hour (inside the team's hours);
 *  - Autopilot: a message waits for that hour later today — never into
 *    tomorrow, never past WhatsApp's 24-hour window, never outside hours;
 *  - the lead page: "Usually writes around 7 pm".
 *
 * Pure parts are tested on their own; the loaders never throw.
 * No next/server imports: reachable from the sweep started by server.ts.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { isOnShift, parseWorkingHours, type WorkingHours } from '@/lib/agents/working-hours'
import { localDate, zonedInstant } from '@/lib/agents/zoned-time'

export const LOOK_BACK_DAYS = 90
export const MIN_SAMPLES = 5
export const MIN_SHARE = 0.4
/** And at least this many day-hours inside that stretch. */
export const MIN_IN_STRETCH = 3
/** A message is "at their hour" from this many minutes before it. */
export const EARLY_MINUTES = 30
/** No waiting for an hour later than this (the next round could fall after midnight). */
export const LAST_HOLD_HOUR = 22
/** With no working hours set, only these daytime hours count as "the team is in". */
export const DAY_FROM_HOUR = 8
export const DAY_TO_HOUR = 20
const ROWS = 1000
const DAY = 86_400_000
const REPLY_CAPABLE = ['owner', 'supervisor', 'admin', 'agent']

export interface UsualHour {
  /** 0-23, business time zone. */
  hour: number
  /** Share of their day-hours inside the busiest three-hour stretch. */
  share: number
  samples: number
}

function localHour(tz: string, at: Date): number | null {
  try {
    const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(at))
    return Number.isInteger(h) && h >= 0 && h <= 23 ? h : null
  } catch {
    return null
  }
}

/** Pure. */
export function usualHour(times: Date[], tz: string): UsualHour | null {
  const seen = new Set<string>()
  const counts = new Array<number>(24).fill(0)
  for (const t of times) {
    if (!(t instanceof Date) || Number.isNaN(t.getTime())) continue
    const day = localDate(tz, t)
    const h = localHour(tz, t)
    if (!day || h === null) continue
    const key = `${day}|${h}`
    if (seen.has(key)) continue
    seen.add(key)
    counts[h]++
  }
  const samples = seen.size
  if (samples < MIN_SAMPLES) return null
  const at = (h: number) => counts[(h + 24) % 24]
  let center = 0
  let best = -1
  for (let h = 0; h < 24; h++) {
    const w = at(h - 1) + at(h) + at(h + 1)
    if (w > best) { best = w; center = h }
  }
  const share = best / samples
  if (share < MIN_SHARE || best < MIN_IN_STRETCH) return null
  // The single busiest hour inside that stretch (the centre on a tie).
  let hour = center
  for (const h of [center - 1, center + 1]) if (at(h) > at(hour)) hour = (h + 24) % 24
  return { hour, share, samples }
}

/** "around 7 pm". */
export function hourText(hour: number): string {
  const h = ((Math.floor(hour) % 24) + 24) % 24
  return `around ${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`
}

/** The customer's hour on a given local date, as an instant; null when the zone or date is not usable. */
export function hourOn(tz: string, date: string, hour: number): Date | null {
  return zonedInstant(tz, date, `${String(hour).padStart(2, '0')}:00`)
}

/**
 * Pure. Until when Autopilot should hold a message, or null to send now:
 * only when their hour is still to come today, the team is open then, and
 * the reply window (if any) is still open well after it.
 */
export function holdUntil(a: {
  now: Date
  tz: string
  hour: number
  /** When the 24-hour reply window closes; null = no window on this channel. */
  windowEndsAt: Date | null
  openAt: (at: Date) => boolean
}): Date | null {
  if (a.hour > LAST_HOLD_HOUR) return null
  const today = localDate(a.tz, a.now)
  if (!today) return null
  const until = hourOn(a.tz, today, a.hour)
  if (!until) return null
  // Already at (or past) their hour today: send now. Never wait into tomorrow.
  if (until.getTime() - EARLY_MINUTES * 60_000 <= a.now.getTime()) return null
  if (a.windowEndsAt && until.getTime() > a.windowEndsAt.getTime() - 60 * 60_000) return null
  if (!a.openAt(until)) return null
  return until
}

/**
 * When the team (anyone who can reply) is on shift at `at`. With no hours set, daytime only
 * (DAY_FROM_HOUR to DAY_TO_HOUR in the business zone): a night-owl customer never gets a 2 am follow-up.
 */
export function teamOpenAt(rotas: WorkingHours[], at: Date, tz: string): boolean {
  if (rotas.length > 0) return rotas.some((r) => isOnShift(r, at))
  const h = localHour(tz, at)
  return h !== null && h >= DAY_FROM_HOUR && h <= DAY_TO_HOUR
}

/** "2026-12-31" -> "2027-01-01": a calendar step, so a 23- or 25-hour day never skips or repeats a date. */
export function nextDate(date: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1))
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10)
}

/**
 * The lead's "last looked at" stamp after a run. A held draft must be looked at again half an hour
 * before the customer's hour, not only when the usual cooldown is up: stamp it so it falls due then,
 * but never later than a normal stamp would.
 */
export function checkStamp(now: Date, recheckAt: Date | null | undefined, cooldownMs: number): Date {
  if (!recheckAt) return now
  const early = new Date(recheckAt.getTime() - cooldownMs)
  return early.getTime() < now.getTime() ? early : now
}

/** The customer's usual hour, from their own messages in this workspace. Never throws. */
export async function loadUsualHour(accountId: string, contactId: string | null, tz: string, now: Date): Promise<UsualHour | null> {
  if (!contactId) return null
  try {
    const since = new Date(now.getTime() - LOOK_BACK_DAYS * DAY).toISOString()
    const rows = await prisma.$queryRaw<Array<{ created_at: Date }>>(Prisma.sql`
      SELECT m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ${accountId}::uuid AND c.contact_id = ${contactId}::uuid
        AND m.sender_type = 'customer' AND m.deleted_at IS NULL AND m.created_at >= ${since}::timestamptz
      ORDER BY m.created_at DESC
      LIMIT ${ROWS}
    `)
    return usualHour(rows.map((r) => new Date(r.created_at)), tz)
  } catch (err) {
    console.warn('[lead-agent] usual reply hour not loaded:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The working hours of everyone who can reply in this workspace. Never throws (empty = always open). */
export async function loadTeamRotas(accountId: string): Promise<WorkingHours[]> {
  try {
    const profiles = await prisma.profile.findMany({
      where: { account_id: accountId, account_role: { in: REPLY_CAPABLE as never } },
      select: { working_hours: true },
    })
    return profiles.map((p) => parseWorkingHours(p.working_hours)).filter((r): r is WorkingHours => r !== null)
  } catch {
    return []
  }
}

/** Tomorrow at the customer's hour when the team is open then; else null (the caller keeps its own time). */
export function followUpAt(a: { now: Date; tz: string; hour: number; openAt: (at: Date) => boolean }): Date | null {
  const today = localDate(a.tz, a.now)
  const tomorrow = today ? nextDate(today) : null
  if (!tomorrow) return null
  const at = hourOn(a.tz, tomorrow, a.hour)
  if (!at || at.getTime() <= a.now.getTime() || !a.openAt(at)) return null
  return at
}

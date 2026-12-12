import { zonedDayRange } from '@/lib/admin-chat/brief-rules'

/**
 * "When is this true?" for a knowledge entry, decided in the business zone.
 *
 * The date boxes in Settings → AI → Training send a bare date such as
 * "2026-12-12", and the server stores that as midnight UTC. Read as an
 * instant that is 05:30 in Kolkata — an offer "until 12 December" would
 * stop being quoted at 05:30 on 12 December, and one "from 12 December"
 * would start 5.5 hours into the day. West of UTC it is worse: the end date
 * would already be over the evening before.
 *
 * So a value at exactly 00:00:00.000 UTC is read as a calendar date, not an
 * instant:
 *   - a start date begins at the start of that day in the business zone;
 *   - an end date runs to the end of that day in the business zone.
 * Any other value (an ISO time with an offset from an API caller) keeps its
 * exact moment. Null means "no limit that way". Pure; the zone comes from
 * businessTimezone (never the server clock for the date).
 */

const DAY_MS = 86_400_000

/** True when the value was stored from a bare date (midnight UTC). */
function isDateOnly(d: Date): boolean {
  return d.getTime() % DAY_MS === 0
}

function calendarDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** The first moment the entry may be used, or null for no start limit. */
export function validFromInstant(from: Date | null | undefined, zone: string): Date | null {
  if (!from) return null
  return isDateOnly(from) ? zonedDayRange(calendarDate(from), zone).start : from
}

/** The last moment the entry may be used (inclusive), or null for no end limit. */
export function validUntilInstant(until: Date | null | undefined, zone: string): Date | null {
  if (!until) return null
  // End of the day is the start of the next one, less a millisecond.
  return isDateOnly(until) ? new Date(zonedDayRange(calendarDate(until), zone).end.getTime() - 1) : until
}

export function isValidNow(
  entry: { effective_from?: Date | null; effective_until?: Date | null },
  now: Date,
  zone: string,
): boolean {
  const start = validFromInstant(entry.effective_from, zone)
  const end = validUntilInstant(entry.effective_until, zone)
  if (start && now.getTime() < start.getTime()) return false
  if (end && now.getTime() > end.getTime()) return false
  return true
}

/** How far outside "now" the database may look when pre-filtering: wider
 *  than any zone offset plus the whole-day reading of a bare date, so the
 *  exact decision is always made by isValidNow. */
export const VALIDITY_PREFILTER_MS = 2 * DAY_MS

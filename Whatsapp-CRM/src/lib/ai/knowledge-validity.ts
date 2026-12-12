import { zonedDayRange } from '@/lib/admin-chat/brief-rules'

/**
 * "When is this true?" for a knowledge entry.
 *
 * Stored values are exact moments, read exactly: an entry is valid from its
 * start to its end inclusive, null meaning "no limit that way". A value at
 * exactly 00:00:00Z is an exact moment like any other — never widened.
 *
 * The Training screen's date boxes send a bare date ("2026-12-12"). Read as
 * an instant that is 05:30 in Kolkata, so an offer "until 12 December"
 * would stop at 05:30 that day. The routes therefore turn a bare date into
 * the start (from) or the last millisecond (until) of that day in the
 * business's own zone, with parseValidityInput, before saving; the zone
 * comes from businessTimezone (never the server clock). Entries saved
 * before this keep the moment they were saved with.
 */

export function isValidNow(
  entry: { effective_from?: Date | null; effective_until?: Date | null },
  now: Date,
): boolean {
  if (entry.effective_from && now.getTime() < entry.effective_from.getTime()) return false
  if (entry.effective_until && now.getTime() > entry.effective_until.getTime()) return false
  return true
}

const BARE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * A validity input from the screen or an API caller, as the moment to save.
 * A bare YYYY-MM-DD means that whole day in `zone`; anything else is parsed
 * as the exact moment it names. Empty or unreadable is null (no limit).
 */
export function parseValidityInput(value: string | null | undefined, edge: 'from' | 'until', zone: string): Date | null {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return null
  const bare = BARE_DATE.exec(text)
  if (bare) {
    const [y, m, d] = [Number(bare[1]), Number(bare[2]), Number(bare[3])]
    // Reject a date the calendar does not have (2026-13-45, 2026-02-31).
    const check = new Date(Date.UTC(y, m - 1, d))
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null
    const range = zonedDayRange(text, zone)
    return edge === 'from' ? range.start : new Date(range.end.getTime() - 1)
  }
  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

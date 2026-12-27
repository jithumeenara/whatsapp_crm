/**
 * Lead AI step 6d: the customer's own clock, and the business's festival days.
 *
 * Customers abroad (the Gulf above all) are found from their phone's country
 * code. Only countries with one time zone are listed, so the clock is never
 * a guess. When their clock differs from the business's:
 *  - Autopilot sends nothing during their night (NIGHT_FROM to NIGHT_TO,
 *    their time), and never waits for an hour that falls in it;
 *  - a follow-up with no learned hour (step 6e) goes to their evening, when
 *    the team is in then;
 *  - the lead page shows "Their time now: 5:30 pm (UAE)".
 *
 * Festival days: the days the owner turned on under festival greetings
 * (greeting-days.ts, read-only here). On one, Autopilot sends no sales
 * follow-up and a new follow-up moves to the next day. With festival
 * greetings off there is no pause: one list, nothing new to set.
 *
 * Loaders never throw. No next/server imports: reachable from the sweep.
 */
import { splitE164 } from '@/lib/country-codes'
import { localDate, offsetAt, zonedInstant } from '@/lib/agents/zoned-time'
import { daysFor, regionsFor, type FestivalSettings } from '@/lib/ai/greeting-days'
import { nextDate } from './reply-hour'

/** Their night: from this hour... */
export const NIGHT_FROM = 22
/** ...until this hour, their time. */
export const NIGHT_TO = 8
/** "Their evening" for a follow-up when no usual hour is known. */
export const EVENING_HOUR = 18
const MAX_FESTIVAL_SKIPS = 3

/** Countries with a single time zone, where many customers of Indian businesses live or work. */
const ZONES: Record<string, { tz: string; label: string }> = {
  IN: { tz: 'Asia/Kolkata', label: 'India' },
  AE: { tz: 'Asia/Dubai', label: 'UAE' },
  SA: { tz: 'Asia/Riyadh', label: 'Saudi Arabia' },
  QA: { tz: 'Asia/Qatar', label: 'Qatar' },
  KW: { tz: 'Asia/Kuwait', label: 'Kuwait' },
  BH: { tz: 'Asia/Bahrain', label: 'Bahrain' },
  OM: { tz: 'Asia/Muscat', label: 'Oman' },
  SG: { tz: 'Asia/Singapore', label: 'Singapore' },
  MY: { tz: 'Asia/Kuala_Lumpur', label: 'Malaysia' },
  LK: { tz: 'Asia/Colombo', label: 'Sri Lanka' },
  NP: { tz: 'Asia/Kathmandu', label: 'Nepal' },
  BD: { tz: 'Asia/Dhaka', label: 'Bangladesh' },
  PK: { tz: 'Asia/Karachi', label: 'Pakistan' },
  GB: { tz: 'Europe/London', label: 'UK' },
  DE: { tz: 'Europe/Berlin', label: 'Germany' },
  FR: { tz: 'Europe/Paris', label: 'France' },
  IT: { tz: 'Europe/Rome', label: 'Italy' },
  NZ: { tz: 'Pacific/Auckland', label: 'New Zealand' },
}

export interface CustomerClock {
  tz: string
  label: string
}

/** Their clock, when it is known and differs from the business's right now; else null. Pure. */
export function customerClock(phone: string | null | undefined, businessTz: string, now: Date): CustomerClock | null {
  const p = String(phone ?? '').replace(/[\s()-]/g, '')
  if (!p) return null
  // A bare 10-digit number is a local one (no country code): 9715551234 is not a UAE number.
  if (!p.startsWith('+') && !p.startsWith('00') && p.replace(/\D/g, '').length < 11) return null
  const e164 = p.startsWith('+') ? p : p.startsWith('00') ? `+${p.slice(2)}` : `+${p}`
  if (!/^\+\d{7,15}$/.test(e164)) return null
  const split = splitE164(e164)
  const zone = split ? ZONES[split.iso] : undefined
  if (!zone) return null
  const theirs = offsetAt(zone.tz, now)
  const ours = offsetAt(businessTz, now)
  if (theirs === null || ours === null || theirs === ours) return null
  return zone
}

function hourIn(tz: string, at: Date): number | null {
  try {
    const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(at))
    return Number.isInteger(h) ? h : null
  } catch {
    return null
  }
}

/** Night where the customer is. Pure. */
export function isNightFor(clock: CustomerClock | null, at: Date): boolean {
  if (!clock) return false
  const h = hourIn(clock.tz, at)
  return h !== null && (h >= NIGHT_FROM || h < NIGHT_TO)
}

/** "Their time now: 5:30 pm (UAE)". */
export function theirTimeText(clock: CustomerClock, now: Date): string {
  const t = new Intl.DateTimeFormat('en-IN', { timeZone: clock.tz, hour: 'numeric', minute: '2-digit' }).format(now).replace(/\s+/g, ' ')
  return `Their time now: ${t} (${clock.label})`
}

/** The festival on a business date (YYYY-MM-DD), or null: festival greetings on, a day of the region, turned on. Pure. */
export function festivalOn(settings: FestivalSettings, regions: readonly string[], date: string | null): string | null {
  if (!settings.on || !date) return null
  const hits = daysFor(settings, regions, date).filter((d) => d.on && d.date === date)
  return hits.length ? hits.map((d) => d.name).join(' and ') : null
}

export type FestivalCheck = (date: string | null) => string | null
const NONE: FestivalCheck = () => null

/** The business's festival check. Never throws (no pause when anything is missing). */
export async function loadFestivalCheck(accountId: string): Promise<FestivalCheck> {
  try {
    const [{ festivalSettingsFor }, { loadCompanyProfile }] = await Promise.all([import('@/lib/ai/reply-style-store'), import('@/lib/ai/company-profile')])
    const [settings, profile] = await Promise.all([festivalSettingsFor(accountId), loadCompanyProfile(accountId).catch(() => null)])
    if (!settings.on) return NONE
    const regions = regionsFor(profile).regions
    return (date) => festivalOn(settings, regions, date)
  } catch (err) {
    console.warn('[lead-agent] festival days not loaded:', err instanceof Error ? err.message : err)
    return NONE
  }
}

/** The same clock time on the next calendar day in tz (safe across a clock change). */
function sameTimeNextDay(at: Date, tz: string): Date {
  const date = localDate(tz, at)
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  const day = date ? nextDate(date) : null
  const next = day ? zonedInstant(tz, day, time) : null
  return next ?? new Date(at.getTime() + 86_400_000)
}

/**
 * A follow-up's time moved past festival days (same clock time, next day), at most a few days.
 * Returns the time and the festivals skipped. Pure.
 */
export function pastFestivals(dueAt: Date, tz: string, festival: FestivalCheck): { dueAt: Date; skipped: string[] } {
  let at = dueAt
  const skipped: string[] = []
  for (let i = 0; i < MAX_FESTIVAL_SKIPS; i++) {
    const name = festival(localDate(tz, at))
    if (!name) break
    skipped.push(name)
    at = sameTimeNextDay(at, tz)
  }
  return { dueAt: at, skipped }
}

/**
 * The first time on the same business date, from the given time on (then from 8:00),
 * in half-hour steps, that passes isOpen (team in, not their night); null if none. Pure.
 */
export function openTimeOnDay(at: Date, tz: string, isOpen: (at: Date) => boolean): Date | null {
  if (isOpen(at)) return at
  const date = localDate(tz, at)
  if (!date) return null
  const slots: Date[] = []
  for (let m = 8 * 60; m <= 20 * 60; m += 30) {
    const t = zonedInstant(tz, date, `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`)
    if (t) slots.push(t)
  }
  const later = slots.filter((t) => t.getTime() > at.getTime())
  const earlier = slots.filter((t) => t.getTime() < at.getTime())
  return [...later, ...earlier].find(isOpen) ?? null
}

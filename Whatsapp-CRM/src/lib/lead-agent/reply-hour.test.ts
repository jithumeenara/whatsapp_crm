import { describe, expect, it } from 'vitest'
import { checkStamp, followUpAt, holdUntil, hourText, MIN_SAMPLES, nextDate, teamOpenAt, usualHour } from './reply-hour'
import type { WorkingHours } from '@/lib/agents/working-hours'

// Step 6e: the hour each customer usually writes. Times are UTC; Kolkata is +5:30.
const TZ = 'Asia/Kolkata'
/** A message on 2026-12-<day> at hh:mm in Kolkata. */
const ist = (day: number, hh: number, mm = 0) => new Date(Date.UTC(2026, 11, day, hh, mm) - 330 * 60_000)

describe('usualHour', () => {
  it('the hour they write most, in the business zone', () => {
    const times = [ist(1, 19, 5), ist(2, 19, 40), ist(3, 20, 10), ist(4, 19, 15), ist(5, 9, 0), ist(6, 19, 30)]
    expect(usualHour(times, TZ)).toMatchObject({ hour: 19, samples: 6 })
  })
  it('a burst of messages in one hour counts once, so a single long chat is not a habit', () => {
    const burst = Array.from({ length: 20 }, (_, i) => ist(1, 22, i))
    expect(MIN_SAMPLES).toBe(5)
    expect(usualHour(burst, TZ)).toBeNull()
    expect(usualHour([...burst, ist(2, 10), ist(3, 10), ist(4, 10)], TZ)).toBeNull() // 4 day-hours, under 5
  })
  it('someone who writes at any time has no usual hour', () => {
    const spread = [ist(1, 2), ist(2, 6), ist(3, 10), ist(4, 14), ist(5, 18), ist(6, 22)]
    expect(usualHour(spread, TZ)).toBeNull()
  })
  it('two messages at the same time of day are not yet a habit (at least 3 in the stretch)', () => {
    expect(usualHour([ist(1, 5), ist(2, 5), ist(3, 11), ist(4, 15), ist(5, 20)], TZ)).toBeNull()
    expect(usualHour([ist(1, 5), ist(2, 5), ist(3, 6), ist(4, 15), ist(5, 20)], TZ)?.hour).toBe(5)
  })
  it('the stretch wraps around midnight', () => {
    const times = [ist(1, 23, 10), ist(2, 0, 20), ist(3, 23, 30), ist(4, 23, 50), ist(5, 0, 5), ist(6, 15)]
    expect(usualHour(times, TZ)?.hour).toBe(23)
  })
  it('bad input is ignored', () => {
    expect(usualHour([new Date('nope')], TZ)).toBeNull()
    expect(usualHour([], TZ)).toBeNull()
  })
})

describe('hourText', () => {
  it('reads as a clock', () => {
    expect(hourText(19)).toBe('around 7 pm')
    expect(hourText(0)).toBe('around 12 am')
    expect(hourText(12)).toBe('around 12 pm')
    expect(hourText(9)).toBe('around 9 am')
  })
})

describe('holdUntil (Autopilot waits for their hour)', () => {
  const open = () => true
  const now = ist(6, 15, 30)
  it('their hour later today: wait until it', () => {
    expect(holdUntil({ now, tz: TZ, hour: 19, windowEndsAt: null, openAt: open })).toEqual(ist(6, 19))
  })
  it('already at or past their hour (from half an hour before): send now, never wait into tomorrow', () => {
    expect(holdUntil({ now, tz: TZ, hour: 15, windowEndsAt: null, openAt: open })).toBeNull()
    expect(holdUntil({ now, tz: TZ, hour: 16, windowEndsAt: null, openAt: open })).toBeNull() // 30 min away
    expect(holdUntil({ now, tz: TZ, hour: 9, windowEndsAt: null, openAt: open })).toBeNull()
  })
  it('never past the 24-hour window (an hour of margin)', () => {
    expect(holdUntil({ now, tz: TZ, hour: 19, windowEndsAt: ist(6, 19, 30), openAt: open })).toBeNull()
    expect(holdUntil({ now, tz: TZ, hour: 19, windowEndsAt: ist(6, 20, 0), openAt: open })).toEqual(ist(6, 19))
  })
  it('never late at night: an hour-23 or hour-0 customer is not waited for (the round could fall after midnight)', () => {
    expect(holdUntil({ now, tz: TZ, hour: 23, windowEndsAt: null, openAt: open })).toBeNull()
    expect(holdUntil({ now: ist(6, 23), tz: TZ, hour: 0, windowEndsAt: null, openAt: open })).toBeNull()
    expect(holdUntil({ now, tz: TZ, hour: 22, windowEndsAt: null, openAt: open })).toEqual(ist(6, 22))
  })
  it('never to a time the team is off', () => {
    expect(holdUntil({ now, tz: TZ, hour: 19, windowEndsAt: null, openAt: () => false })).toBeNull()
  })
})

describe('followUpAt', () => {
  const now = ist(6, 15, 30)
  it('tomorrow at their hour when the team is in then; otherwise the caller keeps its time', () => {
    expect(followUpAt({ now, tz: TZ, hour: 19, openAt: () => true })).toEqual(ist(7, 19))
    expect(followUpAt({ now, tz: TZ, hour: 19, openAt: () => false })).toBeNull()
  })
})

describe('teamOpenAt', () => {
  const nineToFive: WorkingHours = {
    timezone: TZ,
    week: {
      mon: { mode: 'full', from: '09:00', to: '17:00' }, tue: { mode: 'full', from: '09:00', to: '17:00' },
      wed: { mode: 'full', from: '09:00', to: '17:00' }, thu: { mode: 'full', from: '09:00', to: '17:00' },
      fri: { mode: 'full', from: '09:00', to: '17:00' }, sat: { mode: 'full', from: '09:00', to: '17:00' },
      sun: { mode: 'off', from: '09:00', to: '17:00' },
    },
  } as WorkingHours
  it('no hours set: daytime only (8 am to 8 pm, business zone); with hours: only on shift', () => {
    expect(teamOpenAt([], ist(6, 23), TZ)).toBe(false)
    expect(teamOpenAt([], ist(6, 2), TZ)).toBe(false)
    expect(teamOpenAt([], ist(6, 8), TZ)).toBe(true)
    expect(teamOpenAt([], ist(6, 20), TZ)).toBe(true)
    // 2026-12-07 is a Monday.
    expect(teamOpenAt([nineToFive], ist(7, 10), TZ)).toBe(true)
    expect(teamOpenAt([nineToFive], ist(7, 19), TZ)).toBe(false)
  })
})

describe('the next calendar day', () => {
  it('is a calendar step, so a 25-hour DST day never makes tomorrow today', () => {
    expect(nextDate('2026-12-31')).toBe('2027-01-01')
    expect(nextDate('2028-02-28')).toBe('2028-02-29')
    expect(nextDate('bad')).toBeNull()
    // 23:30 on the day Europe/London falls back (25 hours): tomorrow is the 26th.
    const lateFallBack = new Date('2026-10-25T23:30:00Z')
    expect(followUpAt({ now: lateFallBack, tz: 'Europe/London', hour: 10, openAt: () => true })).toEqual(new Date('2026-10-26T10:00:00Z'))
  })
})

describe('checkStamp (when the sweep looks at a held lead again)', () => {
  const cooldown = 3 * 3_600_000
  it('their hour comes before the usual 3 hours are up: due at half an hour before it', () => {
    const now = ist(6, 17)
    // Due when stamp + 3h passes, i.e. at 18:30.
    expect(checkStamp(now, ist(6, 18, 30), cooldown)).toEqual(new Date(ist(6, 18, 30).getTime() - cooldown))
  })
  it('their hour is further off, or no hold: the usual stamp (looked at again within 3 hours, then re-held)', () => {
    const now = ist(6, 14)
    expect(checkStamp(now, ist(6, 18, 30), cooldown)).toEqual(now)
    expect(checkStamp(now, null, cooldown)).toEqual(now)
  })
})

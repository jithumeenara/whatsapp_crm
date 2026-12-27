import { describe, expect, it } from 'vitest'
import { customerClock, festivalOn, isNightFor, pastFestivals, openTimeOnDay, theirTimeText } from './customer-clock'
import { checkAutoSend, type SendFacts } from './limits'
import { NO_FESTIVALS, type FestivalSettings } from '@/lib/ai/greeting-days'

// Step 6d: customers abroad (their own clock) and the business's festival days.
const TZ = 'Asia/Kolkata'
const NOW = new Date('2026-12-27T12:00:00Z') // 17:30 in Kolkata, 16:00 in Dubai

describe('customerClock', () => {
  it('a Gulf number in any written form gives their zone', () => {
    for (const p of ['+971501234567', '971501234567', '00971501234567', '+971 50 123 4567']) {
      expect(customerClock(p, TZ, NOW), p).toEqual({ tz: 'Asia/Dubai', label: 'UAE' })
    }
    expect(customerClock('+966501234567', TZ, NOW)?.label).toBe('Saudi Arabia')
  })
  it('the business\'s own zone, a local 10-digit number, an unknown or many-zone country: no clock', () => {
    expect(customerClock('+919847012345', TZ, NOW)).toBeNull()
    expect(customerClock('9715551234', TZ, NOW)).toBeNull() // a local number, not +971
    expect(customerClock('+12025550123', TZ, NOW)).toBeNull() // US has many zones
    expect(customerClock('', TZ, NOW)).toBeNull()
    expect(customerClock('abc', TZ, NOW)).toBeNull()
    // A business in Dubai: an Indian customer is the one abroad.
    expect(customerClock('+919847012345', 'Asia/Dubai', NOW)?.label).toBe('India')
  })
})

describe('their night and time', () => {
  const uae = { tz: 'Asia/Dubai', label: 'UAE' }
  it('night is 10 pm to 8 am their time', () => {
    expect(isNightFor(uae, new Date('2026-12-27T18:30:00Z'))).toBe(true) // 22:30 Dubai
    expect(isNightFor(uae, new Date('2026-12-27T03:59:00Z'))).toBe(true) // 07:59
    expect(isNightFor(uae, new Date('2026-12-27T04:00:00Z'))).toBe(false) // 08:00
    expect(isNightFor(null, new Date('2026-12-27T20:00:00Z'))).toBe(false)
  })
  it('reads as a clock with the country', () => {
    expect(theirTimeText(uae, NOW)).toMatch(/^Their time now: 4:00\spm \(UAE\)$/)
  })
})

describe('festival days', () => {
  const on: FestivalSettings = { on: true, days: { 'onam-2027': { on: true } }, custom: [{ key: 'c1', name: 'Shop anniversary', date: '2027-02-02', on: true }] }
  it('only days turned on, of this region, with festival greetings on', () => {
    expect(festivalOn(on, ['IN', 'IN-KL'], '2027-09-12')).toBe('Onam (Thiruvonam)')
    expect(festivalOn(on, ['IN'], '2027-09-12')).toBeNull() // Onam is Kerala's
    expect(festivalOn(on, ['IN'], '2027-02-02')).toBe('Shop anniversary') // the owner's own day, any region
    expect(festivalOn(on, ['IN'], '2027-01-26')).toBe('Republic Day') // a fixed day is on by default
    expect(festivalOn({ ...on, days: { 'republic-day-2027': { on: false } } }, ['IN'], '2027-01-26')).toBeNull()
    expect(festivalOn({ ...on, on: false }, ['IN', 'IN-KL'], '2027-09-12')).toBeNull()
    expect(festivalOn(NO_FESTIVALS, ['IN'], '2027-01-26')).toBeNull()
    expect(festivalOn(on, ['IN'], null)).toBeNull()
  })
  it('a follow-up due on a festival moves to the next day, same time, past back-to-back days', () => {
    const check = (d: string | null) => (d === '2027-11-01' ? 'Kerala Piravi' : d === '2027-11-02' ? 'Shop day' : null)
    const r = pastFestivals(new Date('2027-11-01T05:00:00Z'), TZ, check)
    expect(r).toEqual({ dueAt: new Date('2027-11-03T05:00:00Z'), skipped: ['Kerala Piravi', 'Shop day'] })
    expect(pastFestivals(new Date('2027-11-05T05:00:00Z'), TZ, check).skipped).toEqual([])
  })
})

describe('Autopilot limits', () => {
  const ok: SendFacts = {
    mode: 'autopilot', optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'new', leadLost: false, leadWon: false, inWorkingHours: true,
    windowOpen: true, kind: 'text', hasApprovedTemplate: true, lastSender: 'agent', humanActiveRecently: false,
    customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0, sentTodayInWorkspace: 0, dailyCap: 50,
  }
  it('a festival day sends no sales follow-up', () => {
    expect(checkAutoSend({ ...ok, festivalToday: 'Onam (Thiruvonam)' })).toEqual({ allow: false, code: 'festival', reason: 'Today is Onam (Thiruvonam), so no sales follow-ups go out.' })
  })
  it('night where the customer is: held for their morning', () => {
    expect(checkAutoSend({ ...ok, customerNight: 'UAE' })).toMatchObject({ allow: false, code: 'customer_night' })
  })
  it('not known blocks nothing', () => {
    expect(checkAutoSend({ ...ok, festivalToday: null, customerNight: null })).toEqual({ allow: true })
  })
})

describe('openTimeOnDay and the calendar step', () => {
  it('first half-hour that day that suits both; null when none', () => {
    const uk = customerClock('+447700900123', 'Asia/Kolkata', new Date('2026-12-06T10:00:00Z'))
    const open = (at: Date) => !isNightFor(uk, at)
    // 10:30 in Kolkata (05:00 UK) -> 13:30 Kolkata (08:00 UK).
    expect(openTimeOnDay(new Date('2026-12-07T05:00:00Z'), 'Asia/Kolkata', open)).toEqual(new Date('2026-12-07T08:00:00Z'))
    expect(openTimeOnDay(new Date('2026-12-07T05:00:00Z'), 'Asia/Kolkata', () => false)).toBeNull()
  })
  it('a festival move keeps the clock time across a clock change (London, 29 Mar 2026)', () => {
    const moved = pastFestivals(new Date('2026-03-28T10:30:00Z'), 'Europe/London', (d) => (d === '2026-03-28' ? 'Fest' : null))
    // 10:30 GMT on the 28th -> 10:30 BST on the 29th = 09:30 UTC.
    expect(moved).toEqual({ dueAt: new Date('2026-03-29T09:30:00Z'), skipped: ['Fest'] })
  })
})

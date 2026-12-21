import { describe, expect, it } from 'vitest'
import { GREETING_DAYS, daysFor, festivalBlock, greetingToday, isIsoDate, parseFestivalSettings, regionsFor, type FestivalSettings } from './greeting-days'

/**
 * Human-like AI plan 2b (owner, 2026-12-12): festival and national-day
 * greetings for the business's own region, from a list the owner can edit,
 * never computed; off until the owner turns it on.
 */

const on = (extra: Partial<FestivalSettings> = {}): FestivalSettings => ({ on: true, days: {}, custom: [], ...extra })
const KERALA = regionsFor({ country: 'India', state: 'Kerala' }).regions

describe('region from the Business profile', () => {
  it('a Kerala business gets India and Kerala days', () => {
    expect(regionsFor({ country: 'India', state: 'Kerala' })).toEqual({ regions: ['IN', 'IN-KL'], label: 'Kerala, India' })
  })
  it('no country but an Indian time zone is India', () => {
    expect(regionsFor({ country: '', state: 'Tamil Nadu', timezone: 'Asia/Kolkata' }).regions).toEqual(['IN', 'IN-TN'])
  })
  it('another country gets none of the Indian days (only its own added days)', () => {
    expect(regionsFor({ country: 'United Arab Emirates', state: 'Dubai', timezone: 'Asia/Dubai' }).regions).toEqual([])
  })
})

describe('the greeting of the day', () => {
  it('off by default: nothing, even on Christmas', () => {
    expect(greetingToday(parseFestivalSettings(null), KERALA, '2026-12-25')).toBeNull()
  })

  it('a fixed day is on once the owner switches greetings on', () => {
    expect(greetingToday(on(), KERALA, '2026-12-25')).toBe('Merry Christmas')
    expect(greetingToday(on(), KERALA, '2026-12-24')).toBeNull()
  })

  it('a day that can move stays off until the owner turns it on, on the date they set', () => {
    expect(greetingToday(on(), KERALA, '2027-09-12')).toBeNull()
    const checked = on({ days: { 'onam-2027': { on: true, date: '2027-09-13' } } })
    expect(greetingToday(checked, KERALA, '2027-09-12')).toBeNull()
    expect(greetingToday(checked, KERALA, '2027-09-13')).toBe('Happy Onam')
  })

  it('another region’s festival is never said', () => {
    const holi = on({ days: { 'holi-2027': { on: true } } })
    expect(greetingToday(holi, KERALA, '2027-03-23')).toBeNull()
    expect(greetingToday(holi, ['IN', 'IN-N'], '2027-03-23')).toBe('Happy Holi')
  })

  it('a switched-off day is not said', () => {
    expect(greetingToday(on({ days: { 'christmas-2026': { on: false } } }), KERALA, '2026-12-25')).toBeNull()
  })

  it("the owner's own day works in any country", () => {
    const own = on({ custom: [{ key: 'c1', name: 'Founders Day', date: '2027-02-02', on: true }] })
    expect(greetingToday(own, [], '2027-02-02')).toBe('Happy Founders Day')
  })

  it('two on one day are both said', () => {
    expect(greetingToday(on(), ['IN', 'IN-KL', 'IN-KA'], '2027-11-01')).toBe('Happy Karnataka Rajyotsava and Happy Kerala Piravi')
  })
})

describe('the list the owner sees', () => {
  it('only upcoming days of the region, by date, with moving days marked', () => {
    const list = daysFor(on(), KERALA, '2027-09-01')
    expect(list[0]).toMatchObject({ key: 'onam-2027', on: false, checkDate: true })
    expect(list.map((d) => d.key)).not.toContain('holi-2027')
    expect(list.every((d) => d.date >= '2027-09-01')).toBe(true)
  })
})

describe('stored settings are read safely', () => {
  it('drops unknown keys, bad dates and empty names; keeps at most 20 own days', () => {
    const parsed = parseFestivalSettings({
      on: true,
      days: { 'onam-2027': { on: true, date: '2027-02-30' }, 'made-up': { on: true } },
      custom: [{ key: 'a', name: '<b>x</b>', date: '2027-01-05' }, { key: 'b', name: '', date: '2027-01-05' }, ...Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, name: 'Day', date: '2027-02-01' }))],
    })
    expect(parsed.days).toEqual({ 'onam-2027': { on: true } })
    expect(parsed.custom[0].name).toBe('bx/b')
    expect(parsed.custom.length).toBe(20)
  })

  it('real dates only', () => {
    expect(isIsoDate('2027-02-28')).toBe(true)
    expect(isIsoDate('2027-02-29')).toBe(false)
    expect(isIsoDate('27-02-2027')).toBe(false)
  })

  it('every listed day has a real date, a region and a greeting', () => {
    for (const d of GREETING_DAYS) {
      expect(isIsoDate(d.date)).toBe(true)
      expect(d.regions.length).toBeGreaterThan(0)
      expect(d.greeting.length).toBeGreaterThan(3)
    }
    expect(new Set(GREETING_DAYS.map((d) => d.key)).size).toBe(GREETING_DAYS.length)
  })
})

describe('the prompt line', () => {
  it('wishes them beside the greeting, and still answers', () => {
    expect(festivalBlock('Happy Onam')).toMatch(/"Happy Onam" in their language/)
    expect(festivalBlock('Happy Onam')).toMatch(/then answer in the same message/)
  })
})

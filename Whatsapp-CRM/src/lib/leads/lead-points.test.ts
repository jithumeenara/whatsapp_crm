import { describe, expect, it } from 'vitest'
import {
  BASE, COLD_WARN_POINTS, goingCold, HISTORY_DAYS, leadPoints, pushHistory, RATING_MAX, readHistory, scoreWeekAgo, SIGNALS_CAP, trendOf,
  type PointsInput,
} from './lead-points'

const NOW = new Date('2026-12-21T10:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000)
const LADDER = ['Hot', 'Warm', 'Cold']

function input(over: Partial<PointsInput> = {}): PointsInput {
  return { status: 'new', won: false, lost: false, score: 'Cold', ladder: LADDER, ...over }
}

describe('leadPoints', () => {
  it('closed, won and lost leads have no score', () => {
    expect(leadPoints(input({ status: 'closed' }), NOW)).toBeNull()
    expect(leadPoints(input({ won: true }), NOW)).toBeNull()
    expect(leadPoints(input({ lost: true }), NOW)).toBeNull()
  })

  it('a cold lead with nothing known sits at the base, with no reasons', () => {
    const r = leadPoints(input(), NOW)!
    expect(r.points).toBe(BASE)
    expect(r.reasons).toEqual([])
  })

  it('the rating follows the account ladder, case-insensitively, including renamed or longer ladders', () => {
    expect(leadPoints(input({ score: 'hot' }), NOW)!.points).toBe(BASE + RATING_MAX)
    expect(leadPoints(input({ score: 'Warm' }), NOW)!.reasons).toContainEqual({ points: 13, text: 'Rated Warm' })
    const four = ['Very hot', 'Hot', 'Warm', 'Cold']
    expect(leadPoints(input({ score: 'Hot', ladder: four }), NOW)!.reasons).toContainEqual({ points: 17, text: 'Rated Hot' })
    // A level the ladder does not know adds nothing rather than guessing.
    expect(leadPoints(input({ score: 'Lukewarm' }), NOW)!.points).toBe(BASE)
  })

  it('counts each reason with its points and lists the biggest first', () => {
    const r = leadPoints(input({
      score: 'Hot',
      status: 'appointment_fixed',
      lastCustomerAt: daysAgo(1),
      stage: { stage: 'hot', signals: ['asked_how_to_proceed', 'asked_price'] },
    }), NOW)!
    expect(r.reasons.map((x) => x.text)).toEqual([
      'Rated Hot', 'Chat reading: ready to go ahead', 'Appointment fixed', 'Asked how to go ahead', 'Customer wrote yesterday', 'Asked about the price',
    ])
    expect(r.points).toBe(100) // 30+25+15+15+10+10+5 = 110, capped
  })

  it('positive signals share a cap; a "no" always counts and a repeated signal counts once', () => {
    const r = leadPoints(input({
      stage: { stage: 'enquiry', signals: ['asked_how_to_proceed', 'gave_timeline', 'asked_price', 'asked_availability', 'asked_price', 'said_no'] },
    }), NOW)!
    const plus = r.reasons.filter((x) => x.points > 0).reduce((n, x) => n + x.points, 0)
    expect(plus).toBe(SIGNALS_CAP)
    expect(r.reasons.filter((x) => x.text === 'Asked about the price')).toHaveLength(1)
    expect(r.reasons).toContainEqual({ points: -15, text: 'Said no' })
  })

  it('the customer going quiet pulls the score down step by step; unknown silence says nothing', () => {
    const at = (d: number) => leadPoints(input({ score: 'Hot', lastCustomerAt: daysAgo(d) }), NOW)!.points
    expect(at(0)).toBe(65)
    expect(at(4)).toBe(55)
    expect(at(8)).toBe(45)
    expect(at(20)).toBe(35)
    expect(at(45)).toBe(25)
    expect(leadPoints(input({ score: 'Hot', lastCustomerAt: null }), NOW)!.points).toBe(55)
    // A clock from the future reads as "today", never hotter.
    expect(leadPoints(input({ score: 'Hot', lastCustomerAt: new Date(NOW.getTime() + 86_400_000) }), NOW)!.points).toBe(65)
  })

  it('bad signs pull it down and it never goes below 0', () => {
    const r = leadPoints(input({ leadQuality: 'wrong_enquiry', callOutcome: 'invalid_number', aiVerdict: 'not_enquiry', overdueFollowUps: 2 }), NOW)!
    expect(r.points).toBe(0)
    expect(r.reasons).toContainEqual({ points: -5, text: '2 follow-ups are overdue' })
  })

  it('beforeSilence leaves only the silence out', () => {
    const r = leadPoints(input({ score: 'Hot', status: 'visited', lastCustomerAt: daysAgo(10) }), NOW)!
    expect(r.points).toBe(60)
    expect(r.beforeSilence).toBe(70)
  })
})

describe('goingCold', () => {
  const good = () => leadPoints(input({ score: 'Hot', status: 'visited', lastCustomerAt: daysAgo(10) }), NOW)

  it('warns about a good lead quiet for 7 to 29 days', () => {
    expect(goingCold({ points: good(), lastCustomerAt: daysAgo(10) }, NOW)).toEqual({ quietDays: 10 })
    expect(goingCold({ points: good(), lastCustomerAt: daysAgo(7) }, NOW)).toEqual({ quietDays: 7 })
  })

  it('stays silent too early, too late, for weaker leads and when nothing is known', () => {
    expect(goingCold({ points: good(), lastCustomerAt: daysAgo(6) }, NOW)).toBeNull()
    expect(goingCold({ points: good(), lastCustomerAt: daysAgo(30) }, NOW)).toBeNull()
    expect(goingCold({ points: good(), lastCustomerAt: null }, NOW)).toBeNull()
    expect(goingCold({ points: null, lastCustomerAt: daysAgo(10) }, NOW)).toBeNull()
    const weak = leadPoints(input({ score: 'Warm', lastCustomerAt: daysAgo(10) }), NOW)!
    expect(weak.beforeSilence).toBeLessThan(COLD_WARN_POINTS)
    expect(goingCold({ points: weak, lastCustomerAt: daysAgo(10) }, NOW)).toBeNull()
  })
})

describe('score history', () => {
  it('reads only well-formed entries, oldest first, at most 8', () => {
    const raw = [{ d: '2026-12-20', p: 50 }, { d: 'bad', p: 1 }, { d: '2026-12-19', p: 140 }, 'x', null, { d: '2026-12-18', p: '9' }]
    expect(readHistory(raw)).toEqual([{ d: '2026-12-19', p: 100 }, { d: '2026-12-20', p: 50 }])
    expect(readHistory({})).toEqual([])
    const ten = Array.from({ length: 10 }, (_, i) => ({ d: `2026-12-${String(i + 10).padStart(2, '0')}`, p: i }))
    expect(readHistory(ten)).toHaveLength(HISTORY_DAYS)
  })

  it('one entry per day; today replaces today; the oldest falls off', () => {
    let h = pushHistory([], '2026-12-10', 40)
    h = pushHistory(h, '2026-12-10', 45)
    expect(h).toEqual([{ d: '2026-12-10', p: 45 }])
    for (let i = 11; i <= 20; i++) h = pushHistory(h, `2026-12-${i}`, i)
    expect(h).toHaveLength(HISTORY_DAYS)
    expect(h[0].d).toBe('2026-12-13')
    expect(h.at(-1)).toEqual({ d: '2026-12-20', p: 20 })
  })

  it('a week ago = the newest entry at least 5 days back; none yet = null', () => {
    const h = [{ d: '2026-12-13', p: 40 }, { d: '2026-12-15', p: 50 }, { d: '2026-12-17', p: 70 }]
    expect(scoreWeekAgo(h, '2026-12-21')).toBe(50)
    expect(scoreWeekAgo(h, '2026-12-19')).toBe(40)
    expect(scoreWeekAgo(h, '2026-12-17')).toBeNull()
  })
})

describe('trendOf', () => {
  it('needs a 5-point move to call it up or down', () => {
    expect(trendOf(70, 60)).toBe('up')
    expect(trendOf(55, 60)).toBe('down')
    expect(trendOf(62, 60)).toBe('level')
    expect(trendOf(null, 60)).toBeNull()
    expect(trendOf(60, null)).toBeNull()
  })
})

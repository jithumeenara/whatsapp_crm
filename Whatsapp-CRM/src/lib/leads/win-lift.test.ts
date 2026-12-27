import { describe, expect, it } from 'vitest'
import { buildWinStats, learnedPoints, LEARN_MAX, MIN_CLOSED, MIN_GROUP, type ClosedRow } from './win-lift'
import { leadPoints } from './lead-points'

// Step 6a: the score learns from this business's own won and lost leads.
const rows = (source: string, won: number, lost: number, ad: string | null = null, adName: string | null = null): ClosedRow[] => [
  ...Array.from({ length: won }, () => ({ source, ad_id: ad, ad_name: adName, won: true })),
  ...Array.from({ length: lost }, () => ({ source, ad_id: ad, ad_name: adName, won: false })),
]

describe('what wins here', () => {
  it('needs enough closed leads: under 30 in all, nothing is learned', () => {
    const s = buildWinStats([...rows('instagram', 10, 2), ...rows('website', 2, 10)])
    expect(MIN_CLOSED).toBe(30)
    expect(learnedPoints(s, { source: 'instagram', adId: null })).toBeNull()
  })
  it('a source that wins more often than the business average adds points, with the reason in numbers', () => {
    // 60 closed, 20 won (33%). Instagram 15/20 won (75%), website 5/40 (13%).
    const s = buildWinStats([...rows('instagram', 15, 5), ...rows('website', 5, 35)])
    const up = learnedPoints(s, { source: 'instagram', adId: null })!
    expect(up.points).toBeGreaterThan(0)
    expect(up.points).toBeLessThanOrEqual(LEARN_MAX)
    expect(up.text).toBe('Leads from Instagram win more often here: 15 of 20 (75%) vs 33% overall')
    const down = learnedPoints(s, { source: 'website', adId: null })!
    expect(down.points).toBeLessThan(0)
    expect(down.points).toBeGreaterThanOrEqual(-LEARN_MAX)
    expect(down.text).toBe('Leads from the website win less often here: 5 of 40 (13%) vs 33% overall')
  })
  it('a source with too few closed leads says nothing (under 10)', () => {
    expect(MIN_GROUP).toBe(10)
    const s = buildWinStats([...rows('instagram', 15, 5), ...rows('website', 5, 35), ...rows('referral', 5, 0)])
    expect(learnedPoints(s, { source: 'referral', adId: null })).toBeNull()
  })
  it('an ad with enough closed leads speaks for itself, by its name; otherwise its source does', () => {
    const s = buildWinStats([...rows('whatsapp', 9, 3, 'ad1', 'Onam offer'), ...rows('whatsapp', 3, 30, 'ad2', 'Brand video'), ...rows('whatsapp', 1, 1, 'ad3', 'Tiny')])
    expect(learnedPoints(s, { source: 'whatsapp', adId: 'ad1' })!.text).toBe('Leads from the ad "Onam offer" win more often here: 9 of 12 (75%) vs 28% overall')
    // ad3 has 2 closed leads and whatsapp is the whole business: nothing to say.
    expect(learnedPoints(s, { source: 'whatsapp', adId: 'ad3' })).toBeNull()
  })
  it('an ad with too few closed leads falls back to its source', () => {
    // 60 closed, 20 won. Instagram 15/20; its small ad ad9 has 3 closed leads.
    const s = buildWinStats([...rows('instagram', 13, 4), ...rows('instagram', 2, 1, 'ad9', 'Small ad'), ...rows('website', 5, 35)])
    expect(learnedPoints(s, { source: 'instagram', adId: 'ad9' })!.text).toBe('Leads from Instagram win more often here: 15 of 20 (75%) vs 33% overall')
  })
  it('labels read as plain phrases for any source', () => {
    const s = buildWinStats([...rows('manual', 15, 5), ...rows('meta_lead_ad', 5, 35), ...rows('door_to_door', 15, 5)])
    expect(learnedPoints(s, { source: 'manual', adId: null })!.text).toMatch(/^Leads added by hand win more often/)
    expect(learnedPoints(s, { source: 'meta_lead_ad', adId: null })!.text).toMatch(/^Leads from lead forms win less often/)
    expect(learnedPoints(s, { source: 'door_to_door', adId: null })!.text).toMatch(/^Leads from door to door win more often/)
  })
  it('a long ad name is never cut through an emoji (a half emoji breaks saving the score)', () => {
    const name = 'Big Onam offer for families in the ci 🎉🎉 with free delivery' // 🎉 at 38
    const s = buildWinStats([...rows('whatsapp', 9, 3, 'ad1', name), ...rows('whatsapp', 3, 30, 'ad2', 'x')])
    const t = learnedPoints(s, { source: 'whatsapp', adId: 'ad1' })!.text
    expect(t).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })
  it('a double quote in an ad name does not break the quoting', () => {
    const s = buildWinStats([...rows('whatsapp', 9, 3, 'ad1', 'The "big" sale'), ...rows('whatsapp', 3, 30, 'ad2', 'x')])
    expect(learnedPoints(s, { source: 'whatsapp', adId: 'ad1' })!.text).toMatch(/^Leads from the ad "The 'big' sale" win/)
  })
  it('the business totals can be given separately, so a cut-off list of groups never skews the average', () => {
    // Only the Instagram group came back, but the business closed 60 leads, 20 won.
    const s = buildWinStats(rows('instagram', 15, 5), { won: 20, closed: 60 })
    expect(learnedPoints(s, { source: 'instagram', adId: null })!.text).toBe('Leads from Instagram win more often here: 15 of 20 (75%) vs 33% overall')
  })
  it('a small difference is noise and is left out', () => {
    const s = buildWinStats([...rows('instagram', 10, 20), ...rows('website', 11, 21)])
    expect(learnedPoints(s, { source: 'instagram', adId: null })).toBeNull()
  })
  it('nothing to learn when every lead was won, or none was', () => {
    expect(learnedPoints(buildWinStats(rows('instagram', 40, 0)), { source: 'instagram', adId: null })).toBeNull()
    expect(learnedPoints(buildWinStats([...rows('instagram', 0, 20), ...rows('website', 0, 20)]), { source: 'website', adId: null })).toBeNull()
  })
  it('an ad name is cleaned (no numbers, no markup, short)', () => {
    const s = buildWinStats([...rows('whatsapp', 9, 3, 'ad1', 'Call +91 98470 12345 <b>now</b> for the best Onam offer of the year in Kerala'), ...rows('whatsapp', 3, 30, 'ad2', 'x')])
    const t = learnedPoints(s, { source: 'whatsapp', adId: 'ad1' })!.text
    expect(t).not.toMatch(/98470|12345|<b>/)
    expect(t.length).toBeLessThan(120)
  })
})

describe('the score uses it', () => {
  it('the learned points are one more reason on the lead, never more than ±10', () => {
    const base = { status: 'new', won: false, lost: false, score: 'warm', ladder: ['hot', 'warm', 'cold'] }
    const without = leadPoints(base)!
    const withIt = leadPoints({ ...base, learned: { points: 8, text: 'Instagram leads win more often here (75% vs 33%)' } })!
    expect(withIt.points - without.points).toBe(8)
    expect(withIt.reasons).toContainEqual({ points: 8, text: 'Instagram leads win more often here (75% vs 33%)' })
    const capped = leadPoints({ ...base, learned: { points: 40, text: 'x' } })!
    expect(capped.points - without.points).toBe(10)
  })
})

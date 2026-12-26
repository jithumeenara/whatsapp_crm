import { describe, expect, it } from 'vitest'
import { summarise, type PracticeRows } from './practice-report'

const now = new Date('2026-12-26T12:00:00Z')
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000)
const empty: PracticeRows = { assign: [], followUp: [], waiting: [], drafts: [], scores: [] }

describe('Practice report: what the AI would have done vs what the team did', () => {
  it('nothing practised yet: all zero, no start date, no samples', () => {
    const r = summarise(empty, now)
    expect(r.since).toBeNull()
    expect(r.assign).toEqual({ total: 0, done: 0, quick: 0, medianMinutes: null, pending: 0 })
    expect(r.drafts.samples).toEqual([])
    expect(r.scores).toEqual([])
  })

  it('assign speed: how many the team assigned, how many within the hour, the median, and the too-new ones', () => {
    const r = summarise({
      ...empty,
      assign: [
        { at: ago(10), teamAt: ago(9.5) }, // 30 min
        { at: ago(10), teamAt: ago(7) }, // 180 min
        { at: ago(10), teamAt: ago(9) }, // 60 min: still "within the hour"
        { at: ago(10), teamAt: null }, // never
        { at: ago(0.5), teamAt: null }, // too new
      ],
    }, now)
    expect(r.assign).toEqual({ total: 5, done: 3, quick: 2, medianMinutes: 60, pending: 1 })
    expect(r.since).toBe(ago(10).toISOString())
  })

  it('a team time before the AI\'s (already done) is not counted as the team following it', () => {
    const r = summarise({ ...empty, waiting: [{ at: ago(5), teamAt: ago(6) }] }, now)
    expect(r.waiting.done).toBe(0)
  })

  it('follow-up: done within 48 hours counts; older without one is missed; younger is pending', () => {
    const r = summarise({
      ...empty,
      followUp: [
        { at: ago(72), teamAt: ago(50) }, // 22 h later: done
        { at: ago(100), teamAt: ago(10) }, // 90 h later: missed
        { at: ago(60), teamAt: null }, // missed
        { at: ago(5), teamAt: null }, // pending
      ],
    }, now)
    expect(r.followUp).toEqual({ total: 4, done: 1, pending: 1 })
  })

  it('messages: written vs not written, would send, and the newest samples side by side (team text only when within 48 h)', () => {
    const long = 'x'.repeat(400)
    const r = summarise({
      ...empty,
      drafts: [
        { at: ago(70), text: 'Hi Anu, any questions about the course?', wouldSend: true, teamAt: ago(69), teamText: 'Hello Anu, do you want to join?' },
        { at: ago(80), text: long, wouldSend: false, teamAt: ago(10), teamText: 'Late reply' },
        { at: ago(90), text: null, wouldSend: true, teamAt: null, teamText: null }, // not written (no rating was due)
      ],
    }, now)
    expect(r.drafts.total).toBe(3)
    expect(r.drafts.written).toBe(2)
    expect(r.drafts.wouldSend).toBe(2)
    expect(r.drafts.done).toBe(1)
    expect(r.drafts.samples).toHaveLength(2)
    expect(r.drafts.samples[0]).toMatchObject({ ai: 'Hi Anu, any questions about the course?', team: 'Hello Anu, do you want to join?' })
    expect(r.drafts.samples[1].team).toBeNull() // the team wrote 70 h later: not an answer to this one
    expect(r.drafts.samples[1].ai.length).toBeLessThanOrEqual(300)
    expect(r.drafts.samples[1].ai.endsWith('…')).toBe(true)
  })

  it('at most five samples, newest first', () => {
    const drafts = Array.from({ length: 8 }, (_, i) => ({ at: ago(i + 1), text: `m${i}`, wouldSend: true, teamAt: null, teamText: null }))
    const r = summarise({ ...empty, drafts }, now)
    expect(r.drafts.samples.map((s) => s.ai)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
  })

  it('ratings: per rating, how many leads and how they ended, hot first', () => {
    const r = summarise({
      ...empty,
      scores: [
        { score: 'cold', outcome: 'lost' },
        { score: 'hot', outcome: 'won' },
        { score: 'hot', outcome: 'open' },
        { score: 'warm', outcome: 'won' },
      ],
    }, now)
    expect(r.scores).toEqual([
      { score: 'hot', leads: 2, won: 1, lost: 0 },
      { score: 'warm', leads: 1, won: 1, lost: 0 },
      { score: 'cold', leads: 1, won: 0, lost: 1 },
    ])
  })
})

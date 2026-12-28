import { describe, expect, it } from 'vitest'

// Step 7d-1: which free times are offered, and how they read.
import { pickSpread, slotTooSoon, withSlots, zoneName } from './booking'

const NOW = Date.parse('2026-12-28T04:30:00.000Z') // 10:00 am in India
const s = (iso: string) => ({ start: iso, label: iso })

describe('pickSpread', () => {
  it('one time per day, the first at least 3 hours ahead', () => {
    const free = [
      s('2026-12-28T05:30:00.000Z'), // 11:00 today: too soon
      s('2026-12-28T08:30:00.000Z'), // 2:00 pm today
      s('2026-12-28T09:30:00.000Z'), // 3:00 pm today (same day)
      s('2026-12-29T04:30:00.000Z'), // tomorrow
      s('2026-12-29T05:30:00.000Z'),
      s('2026-12-30T04:30:00.000Z'),
    ]
    expect(pickSpread(free, 'Asia/Kolkata', NOW).map((x) => x.start)).toEqual([
      '2026-12-28T08:30:00.000Z', '2026-12-29T04:30:00.000Z', '2026-12-30T04:30:00.000Z',
    ])
  })

  it('fewer days than three: filled with the next free times, in order', () => {
    const free = [s('2026-12-29T04:30:00.000Z'), s('2026-12-29T05:30:00.000Z'), s('2026-12-29T06:30:00.000Z')]
    expect(pickSpread(free, 'Asia/Kolkata', NOW)).toHaveLength(3)
  })

  it('days follow the business zone, not UTC', () => {
    // 11:00 pm and 12:30 am IST are two different days in India (both the same UTC day).
    const free = [s('2026-12-28T17:30:00.000Z'), s('2026-12-28T19:00:00.000Z'), s('2026-12-30T04:30:00.000Z'), s('2026-12-31T04:30:00.000Z')]
    const out = pickSpread(free, 'Asia/Kolkata', NOW)
    expect(out.map((x) => x.start)).toEqual(['2026-12-28T17:30:00.000Z', '2026-12-28T19:00:00.000Z', '2026-12-30T04:30:00.000Z'])
  })

  it('nothing far enough ahead: none', () => {
    expect(pickSpread([s('2026-12-28T05:30:00.000Z')], 'Asia/Kolkata', NOW)).toEqual([])
  })
})

describe('labels and checks', () => {
  it('the zone has a readable name', () => {
    expect(zoneName('Asia/Kolkata')).toBe('India Standard Time')
    expect(zoneName('Asia/Dubai')).toBe('Gulf Standard Time')
    expect(zoneName('Not/AZone')).toBe('Not/AZone')
  })

  it('the list is numbered under the message', () => {
    expect(withSlots('Hi', [{ start: 'x', label: 'Mon' }, { start: 'y', label: 'Tue' }])).toBe('Hi\n\n1. Mon\n2. Tue')
    expect(withSlots('Hi', [])).toBe('Hi')
  })

  it('slotTooSoon: no times = never; a near, past or unreadable time = yes', () => {
    expect(slotTooSoon({ text: 'x' }, 60, NOW)).toBe(false)
    expect(slotTooSoon({ booking_slots: [{ start: '2026-12-28T08:30:00.000Z', label: 'a' }] }, 60, NOW)).toBe(false)
    expect(slotTooSoon({ booking_slots: [{ start: '2026-12-28T05:00:00.000Z', label: 'a' }] }, 60, NOW)).toBe(true)
    expect(slotTooSoon({ booking_slots: [{ start: 'nonsense', label: 'a' }] }, 60, NOW)).toBe(true)
    expect(slotTooSoon({ booking_slots: [{ label: 'a' }] }, 60, NOW)).toBe(true)
  })
})

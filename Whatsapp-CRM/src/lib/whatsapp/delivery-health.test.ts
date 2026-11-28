import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { judge } from './delivery-health'

// A drop: delivered rate 20 points under the last 7 days, or more than
// 15% failed — never on too few messages to judge.

describe('delivery health', () => {
  it('flags a fall against the 7-day rate', () => {
    expect(judge({ sent_24h: 100, delivered_24h: 60, read_24h: 30, failed_24h: 5, sent_7d: 700, delivered_7d: 665 })).toMatchObject({ delivered_rate_24h: 0.6, delivered_rate_7d: 0.95, drop: true })
  })
  it('flags many failures', () => {
    expect(judge({ sent_24h: 50, delivered_24h: 40, read_24h: 20, failed_24h: 10, sent_7d: 10, delivered_7d: 9 }).drop).toBe(true)
  })
  it('a normal day and a quiet day are not drops', () => {
    expect(judge({ sent_24h: 100, delivered_24h: 92, read_24h: 60, failed_24h: 2, sent_7d: 700, delivered_7d: 660 }).drop).toBe(false)
    expect(judge({ sent_24h: 5, delivered_24h: 0, read_24h: 0, failed_24h: 5, sent_7d: 700, delivered_7d: 660 })).toMatchObject({ drop: false, delivered_rate_24h: null })
  })
})

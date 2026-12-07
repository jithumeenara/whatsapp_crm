import { describe, expect, it } from 'vitest'
import { maskPhones } from './member-alerts'

/**
 * Step 1c review A5: maskPhones joined digit groups across spaces, so a
 * date followed by a time ("2026-12-07 10:30" = 8 + 2 digits + ...) was read
 * as one long number and came out as "…0710:30". Dates, times and lists of
 * small numbers are not phone numbers.
 */
describe('maskPhones keeps dates, times and small numbers', () => {
  it('a date and time together', () => {
    expect(maskPhones('Call-back booked for 2026-12-07 10:30')).toBe('Call-back booked for 2026-12-07 10:30')
    expect(maskPhones('Moved to 2026-12-07T10:30:00')).toBe('Moved to 2026-12-07T10:30:00')
  })
  it('day/month/year with a time, in several writings', () => {
    expect(maskPhones('Call back on 07/12/2026 10:30')).toBe('Call back on 07/12/2026 10:30')
    expect(maskPhones('Slot 7-12-2026 14:45')).toBe('Slot 7-12-2026 14:45')
    expect(maskPhones('Slot 07.12.2026 09:00 to 10:00')).toBe('Slot 07.12.2026 09:00 to 10:00')
  })
  it('a run of small numbers separated by spaces is not one number', () => {
    expect(maskPhones('Batches 10 20 30 40 50 60 are full')).toBe('Batches 10 20 30 40 50 60 are full')
    expect(maskPhones('12 34 56 78 90 12 left')).toBe('12 34 56 78 90 12 left')
  })
  it('a date next to a real number still masks only the number', () => {
    expect(maskPhones('On 2026-12-07 10:30 call 9847012345')).toBe('On 2026-12-07 10:30 call …2345')
  })
})

describe('maskPhones still hides real phone numbers', () => {
  it('international with spaces needs the plus sign', () => {
    expect(maskPhones('Call +91 98470 12345 now')).toBe('Call …2345 now')
    expect(maskPhones('+44 20 7946 0958')).toBe('…0958')
  })
  it('plain, dashed and bracketed numbers', () => {
    expect(maskPhones('9847012345')).toBe('…2345')
    expect(maskPhones('984-701-2345')).toBe('…2345')
    expect(maskPhones('(984) 701 2345')).not.toContain('701')
    expect(maskPhones('919847012345 asked')).toBe('…2345 asked')
  })
  it('the common local style of two groups of five', () => {
    expect(maskPhones('Number 98470 12345 please')).toBe('Number …2345 please')
  })
})

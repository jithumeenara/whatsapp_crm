import { describe, expect, it } from 'vitest'
import { parseValidityInput } from './knowledge-validity'

/**
 * What the Training screen sends for "When is this true?": a bare date
 * ("2026-12-12") means that day in the business's own zone — from the start of
 * it, until the end of it — saved as exact moments. Anything with a time and
 * an offset is taken exactly as given.
 */
describe('parseValidityInput', () => {
  it('"from" a bare date is the start of that day in the business zone', () => {
    expect(parseValidityInput('2026-12-12', 'from', 'Asia/Kolkata')?.toISOString()).toBe('2026-12-11T18:30:00.000Z')
    expect(parseValidityInput('2026-12-12', 'from', 'America/Los_Angeles')?.toISOString()).toBe('2026-12-12T08:00:00.000Z')
  })

  it('"until" a bare date is the last millisecond of that day in the business zone', () => {
    expect(parseValidityInput('2026-12-12', 'until', 'Asia/Kolkata')?.toISOString()).toBe('2026-12-12T18:29:59.999Z')
    expect(parseValidityInput('2026-12-12', 'until', 'UTC')?.toISOString()).toBe('2026-12-12T23:59:59.999Z')
  })

  it('a timestamp with an offset is kept exactly, including exactly 00:00Z', () => {
    expect(parseValidityInput('2026-12-12T10:00:00+05:30', 'until', 'Asia/Kolkata')?.toISOString()).toBe('2026-12-12T04:30:00.000Z')
    expect(parseValidityInput('2026-12-12T00:00:00Z', 'until', 'Asia/Kolkata')?.toISOString()).toBe('2026-12-12T00:00:00.000Z')
  })

  it('empty, missing or unreadable is "no limit"', () => {
    expect(parseValidityInput('', 'from', 'Asia/Kolkata')).toBeNull()
    expect(parseValidityInput(null, 'until', 'Asia/Kolkata')).toBeNull()
    expect(parseValidityInput(undefined, 'until', 'Asia/Kolkata')).toBeNull()
    expect(parseValidityInput('not a date', 'until', 'Asia/Kolkata')).toBeNull()
    expect(parseValidityInput('2026-13-45', 'until', 'Asia/Kolkata')).toBeNull()
  })
})

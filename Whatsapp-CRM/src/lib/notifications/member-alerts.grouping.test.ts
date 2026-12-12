import { describe, expect, it } from 'vitest'
import { maskPhones } from './member-alerts'

/** Step 1c review M2: grouped Indian numbers must still be masked after the date fix. */
describe('maskPhones masks grouped numbers', () => {
  it.each([
    ['984 701 2345', '…2345'],
    ['9847 012 345', '…2345'],
    ['0484 2345678', '…5678'],
    ['98 47 01 23 45', '…2345'],
    ['91 9847 012345', '…2345'],
  ])('%s', (input, out) => {
    expect(maskPhones(input)).toBe(out)
    expect(maskPhones(`Call ${input} today`)).toBe(`Call ${out} today`)
  })
  it('dates with times stay intact', () => {
    expect(maskPhones('2026-12-07 10:30')).toBe('2026-12-07 10:30')
    expect(maskPhones('07-12-2026 10:30')).toBe('07-12-2026 10:30')
  })
})

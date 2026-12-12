import { describe, expect, it } from 'vitest'
import { textHas } from './table-search'

/**
 * Review finding (2026-12-12, low): matching from the start of a word stopped
 * "neurology" answering "urology" — but a number is not a word. A search for
 * 9876543210 must still find a row stored as +919876543210, and a partial
 * number or reference digits must still match.
 */
describe('numbers match anywhere', () => {
  it('a phone number finds the same number stored with a country code', () => {
    expect(textHas('+919876543210', '9876543210')).toBe(true)
    expect(textHas('Phone: 919876543210', '9876543210')).toBe(true)
  })

  it('reference digits inside a code still match', () => {
    expect(textHas('ACS2024-00157', '00157')).toBe(true)
  })

  it('words still match only from their start', () => {
    expect(textHas('Dr. Aruna Murty NEUROLOGY', 'urology')).toBe(false)
    expect(textHas('Dr. Sasikumar UROLOGY', 'urology')).toBe(true)
  })

  it('very short digit runs do not match inside other numbers', () => {
    expect(textHas('Room 2045', '04')).toBe(false)
  })
})

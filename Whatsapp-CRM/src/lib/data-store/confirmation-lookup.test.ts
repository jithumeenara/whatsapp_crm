import { describe, expect, it } from 'vitest'
import { lastFourFromInput, refFromInput, secondFactorHolds } from './confirmation-lookup'

describe('the reference as a person types it', () => {
  it('finds the stored form with a prefix, dashes, spaces, lower case and look-alikes', () => {
    expect(refFromInput('7K2M-9QXD-R5TB')).toBe('7K2M-9QXD-R5TB')
    expect(refFromInput('reg-7k2m-9qxd-r5tb')).toBe('7K2M-9QXD-R5TB')
    expect(refFromInput(' REG 7K2M 9QXD R5TB ')).toBe('7K2M-9QXD-R5TB')
    // O and I read as 0 and 1, the way the search elsewhere forgives them.
    expect(refFromInput('7K2M-9QXD-R5TB'.replace('0', 'O'))).toBe('7K2M-9QXD-R5TB')
    expect(refFromInput('1O1O-1O1O-1O1O')).toBe('1010-1010-1010')
  })

  it('refuses anything that cannot be a reference, without throwing', () => {
    for (const bad of [undefined, null, 5, '', 'ABC', '7K2M-9QXD', 'x'.repeat(500), '!!!!-!!!!-!!!!', {}]) {
      expect(refFromInput(bad)).toBeNull()
    }
  })

  it('keeps a long prefix off the code (only the last 12 characters are the reference)', () => {
    expect(refFromInput('HOSPITAL-7K2M-9QXD-R5TB')).toBe('7K2M-9QXD-R5TB')
  })
})

describe('the last four digits of the phone number', () => {
  it('takes exactly four digits, however they are typed', () => {
    expect(lastFourFromInput('4321')).toBe('4321')
    expect(lastFourFromInput(' 4 3 2 1 ')).toBe('4321')
  })

  it('refuses anything else', () => {
    for (const bad of [undefined, null, '', '432', '43210', 'abcd', '12a4', 4321]) {
      expect(lastFourFromInput(bad)).toBeNull()
    }
  })
})

describe('the second factor', () => {
  it('holds when one of the numbers entered on the form ends in those digits', () => {
    expect(secondFactorHolds(['+91 98765 44321'], '4321')).toBe(true)
    expect(secondFactorHolds(['98765 11111', '+919876544321'], '4321')).toBe(true)
  })

  it('does not hold for other digits', () => {
    expect(secondFactorHolds(['+91 98765 44321'], '4322')).toBe(false)
  })

  it('does not hold when the form had no phone number (the lookup is unavailable for that record)', () => {
    expect(secondFactorHolds([], '4321')).toBe(false)
    expect(secondFactorHolds([undefined, null, '', 'n/a'], '4321')).toBe(false)
  })

  it('does not hold without digits to compare, or for a number shorter than the digits asked', () => {
    expect(secondFactorHolds(['+91 98765 44321'], null)).toBe(false)
    expect(secondFactorHolds(['321'], '4321')).toBe(false)
  })
})

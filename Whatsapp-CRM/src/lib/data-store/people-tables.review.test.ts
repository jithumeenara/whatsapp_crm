import { describe, expect, it } from 'vitest'
import { looksLikeContactList } from './people-tables'

// Invented numbers only.
const rows = (numbers: string[]) => numbers.map((n, i) => `Person ${i + 1}: ${n}`).join('\n')

describe('phone numbers written other ways still make a list', () => {
  it('dashes between groups', () => {
    expect(looksLikeContactList(rows(['984-701-2345', '984-701-2346', '984-701-2347', '984-701-2348', '984-701-2349']))).toBe(true)
  })
  it('dots between groups', () => {
    expect(looksLikeContactList(rows(['984.701.2345', '984.701.2346', '984.701.2347', '984.701.2348', '984.701.2349']))).toBe(true)
  })
  it('a landline with an STD code', () => {
    expect(looksLikeContactList(rows(['0484 2345678', '0484 2345679', '0484 2345680', '0484 2345681', '0484 2345682']))).toBe(true)
  })
  it('foreign numbers without a plus sign', () => {
    expect(looksLikeContactList(rows(['971 50 123 4567', '971 50 123 4568', '971 50 123 4569', '971 50 123 4570', '971 50 123 4571']))).toBe(true)
  })
})

describe('a normal business document is not a list', () => {
  it('one or two of the business\'s own numbers do not trigger it', () => {
    const doc = 'Call us on 984-701-2345 or 0484 2345678. Fees: 3540, 2360, 5900. Dates 2026-10-12 to 2026-10-15. Pin 695583.'
    expect(looksLikeContactList(doc)).toBe(false)
  })
  it('the same number written several ways counts once', () => {
    expect(looksLikeContactList('984-701-2345, 984.701.2345, +91 98470 12345, 9847012345, 098470 12345')).toBe(false)
  })
  it('long account and reference numbers are not phones', () => {
    expect(looksLikeContactList('A/c 1234567890123456\nRef 20261012123456\nIFSC SBIN0001234')).toBe(false)
  })
})

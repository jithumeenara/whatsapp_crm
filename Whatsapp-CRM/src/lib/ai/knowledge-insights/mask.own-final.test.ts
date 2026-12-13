import { describe, expect, it } from 'vitest'
import { personalProblem, looksPersonal } from './mask'

// Third review round: names, dates and ranges, false positives, more bypasses, speed.
const own = { phones: ['04712345678'], emails: ['info@clinic.com'] }
const p = (t: string, names: string[] = [], o = own) => personalProblem(t, names, o)
const phone = /^Remove the phone number /

describe('M1 names and own contacts are normalised too', () => {
  it('finds a Malayalam name written with decomposed vowel signs', () => {
    const decomposed = 'കോമളം' // ക + െ? no: ക േ ാ മ ള ം
    const composed = 'കോമളം'
    expect(p(`${composed} വിളിച്ചു`, [decomposed])).not.toBeNull()
    expect(p(`${decomposed} വിളിച്ചു`, [composed])).not.toBeNull()
  })
  it('finds Jose with a combining accent', () => {
    expect(p('Ask José about the fees', ['José'])).not.toBeNull()
    expect(p('Ask José about the fees', ['José'])).not.toBeNull()
  })
  it('matches an own number written with full-width digits', () => {
    expect(p('Call 0471 2345678', [], { phones: ['０４７１２３４５６７８'], emails: [] })).toBeNull()
  })
})

describe('M2 dates and ranges', () => {
  it.each(['Camp on 2026-12-13', 'Camp on 13.12.2026', 'Camp on 13/12/2026', 'Covid 2019-2020', 'Timings 0900-1700 hrs', 'Hb 12.5-16.5 g/dL', 'Range 150000-450000'])('%s is fine', (t) => {
    expect(p(t)).toBeNull()
  })
  it.each(['Born 12/01/1990', 'DOB: 12.01.1990', 'Date of birth 1990-01-12', 'D.O.B 12-01-1990'])('%s is personal', (t) => {
    expect(p(t)).not.toBeNull()
    expect(looksPersonal(t)).toBe(true)
  })
  it('a phone written as two groups is not a range', () => {
    expect(p('Call 98765-43210')).toMatch(phone)
  })
})

describe('L4 false positives', () => {
  it.each(['Fee 12500000INR', 'Ref 20261213INV', 'Ref 12345678A', 'Batch 24012345B', 'Invoice No.12345678', 'EMI ₹100000/12 months', 'Ratio 12345/678'])('%s is fine', (t) => {
    expect(p(t)).toBeNull()
  })
  it.each(['Mob no 9876543210', 'Ph. No. 9876543210', 'Contact no.9876543210'])('%s is still a phone', (t) => {
    expect(p(t)).toMatch(phone)
  })
})

describe('L5 more bypasses', () => {
  it.each([
    '98765­43210', '98765‎43210', '98765‪43210', '98765,43210', '98765|43210', '98765:43210', '98765*43210', '98765·43210',
    '987/654/3210', '987_654_3210',
  ])('%j is a phone', (t) => {
    expect(p(`Call ${t}`)).toMatch(phone)
  })
  it('Indian and Western amounts are not phones', () => {
    expect(p('Fee 1,25,000 and 1,00,000 paid, 1,000,000,000 in all')).toBeNull()
  })
  it('an address with a symbol before it is not the business address', () => {
    expect(p('anu#info@clinic.com')).not.toBeNull()
    expect(p('anu!info@clinic.com')).not.toBeNull()
  })
})

describe('L6 speed', () => {
  it.each([
    ['digits', '1'.repeat(16000)],
    ['Arabic-Indic digits', '١'.repeat(16000)],
    ['no no no', 'no '.repeat(5400)],
    ['digits then a letter', `${'1'.repeat(15999)}x`],
    ['slashes', '1/'.repeat(8000)],
  ])('%s run in under 50 ms', (_n, text) => {
    personalProblem('warm up 12345', [], own)
    const t0 = performance.now()
    personalProblem(text, [], own)
    expect(performance.now() - t0).toBeLessThan(50)
  })
})

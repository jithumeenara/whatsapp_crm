import { describe, expect, it } from 'vitest'
import { detectValidityDates } from './validity-detect'

// "Now" is 19 December 2026, 10:00 in Kolkata. Kolkata is UTC+5:30 with no
// daylight saving, so the end of 31 March 2027 is 2027-03-31T18:29:59.999Z.
const NOW = new Date('2026-12-19T04:30:00.000Z')
const KOLKATA = 'Asia/Kolkata'
const find = (text: string, timeZone = KOLKATA, now = NOW) => detectValidityDates(text, { timeZone, now })
const untils = (text: string, timeZone = KOLKATA, now = NOW) => find(text, timeZone, now).map((r) => r.until.toISOString())

const END_31_MAR_2027 = '2027-03-31T18:29:59.999Z'

describe('date forms with an end marker', () => {
  it('"31 March 2027" after "valid till"', () => {
    expect(untils('The scholarship offer is valid till 31 March 2027.')).toEqual([END_31_MAR_2027])
  })
  it('"March 31, 2027" after "offer ends on"', () => {
    expect(untils('Offer ends on March 31, 2027 for new students')).toEqual([END_31_MAR_2027])
  })
  it('"31st Mar 27" after "until"', () => {
    expect(untils('Admission open until 31st Mar 27')).toEqual([END_31_MAR_2027])
  })
  it('31/03/2027 is day first', () => {
    expect(untils('Last date: 31/03/2027')).toEqual([END_31_MAR_2027])
  })
  it('31-03-2027 and 31.03.2027', () => {
    expect(untils('Expires on 31-03-2027')).toEqual([END_31_MAR_2027])
    expect(untils('Registration closes on 31.03.2027')).toEqual([END_31_MAR_2027])
  })
  it('ISO 2027-03-31', () => {
    expect(untils('deadline 2027-03-31')).toEqual([END_31_MAR_2027])
  })
  it('04/05/2027 is 4 May, not April 5', () => {
    expect(untils('valid until 04/05/2027')).toEqual(['2027-05-04T18:29:59.999Z'])
  })
  it('the end is the last millisecond of that day in the business zone', () => {
    // New York is UTC-5 in winter: 23:59:59.999 there is 04:59:59.999Z next day.
    expect(untils('valid till 31 January 2027', 'America/New_York')).toEqual(['2027-02-01T04:59:59.999Z'])
  })
})

describe('markers', () => {
  it.each([
    'valid until 15 February 2027',
    'valid upto 15 February 2027',
    'valid up to 15 February 2027',
    'Offer ends 15 February 2027',
    'The batch ends on 15 February 2027',
    'This price expires on 15 February 2027',
    'Last date to apply is 15 February 2027',
    'Applications closes on 15 February 2027',
    'Submit before 15 February 2027',
    'Application deadline: 15 February 2027',
    'Fees are as below till 15 February 2027',
  ])('%s', (text) => {
    expect(untils(text)).toEqual(['2027-02-15T18:29:59.999Z'])
  })
})

describe('years', () => {
  it('a date with no year is the next time it comes round', () => {
    expect(untils('valid till 31 March')).toEqual([END_31_MAR_2027])
    // 10 September went by more than 60 days before 19 December 2026 (a day just gone is this year's: see below).
    expect(untils('offer ends 10 September')).toEqual(['2027-09-10T18:29:59.999Z'])
  })
  it('today itself still counts when the date is today', () => {
    expect(untils('last date 19 December')).toEqual(['2026-12-19T18:29:59.999Z'])
  })
  it('29 February with no year waits for a leap year', () => {
    expect(untils('valid till 29 February')).toEqual(['2028-02-29T18:29:59.999Z'])
  })
})

describe('Malayalam and Manglish', () => {
  it('"31 മാർച്ച് 2027 വരെ"', () => {
    expect(untils('ഈ ഓഫർ 31 മാർച്ച് 2027 വരെ ലഭ്യമാണ്')).toEqual([END_31_MAR_2027])
  })
  it('month then day, no year: "ജനുവരി 15 വരെ"', () => {
    expect(untils('ജനുവരി 15 വരെ അപേക്ഷിക്കാം')).toEqual(['2027-01-15T18:29:59.999Z'])
  })
  it('"അവസാന തീയതി" before the date', () => {
    expect(untils('അപേക്ഷിക്കാനുള്ള അവസാന തീയതി 15/02/2027')).toEqual(['2027-02-15T18:29:59.999Z'])
  })
  it('Manglish "31/03/2027 vare" and "last date"', () => {
    expect(untils('Offer 31/03/2027 vare undu')).toEqual([END_31_MAR_2027])
    expect(untils('Admission last date 15 Feb 2027 aanu')).toEqual(['2027-02-15T18:29:59.999Z'])
  })
  it('old-style chillu spelling of ഡിസംബർ still reads', () => {
    expect(untils('ഡിസംബര്‍ 31 2027 വരെ')).toEqual(['2027-12-31T18:29:59.999Z'])
  })
})

describe('evidence', () => {
  it('is the sentence the date is in, with the date phrase visible', () => {
    const r = find('Fees are Rs 5000. The offer is valid till 31 March 2027. Call us for more.')
    expect(r).toHaveLength(1)
    expect(r[0].evidence).toBe('The offer is valid till 31 March 2027.')
  })
  it('never longer than 300 characters and still holds the date', () => {
    const filler = 'word '.repeat(200)
    const r = find(`${filler} valid till 31 March 2027 ${filler}`)
    expect(r).toHaveLength(1)
    expect(r[0].evidence.length).toBeLessThanOrEqual(300)
    expect(r[0].evidence).toContain('31 March 2027')
  })
  it('a dd.mm.yyyy date does not cut the sentence short', () => {
    const r = find('Registration closes on 31.03.2027 for all batches.')
    expect(r[0].evidence).toBe('Registration closes on 31.03.2027 for all batches.')
  })
})

describe('what it must not invent', () => {
  it('a phone number', () => {
    expect(find('Call us before 5 pm on 98470 12345 or 0484-2345678')).toEqual([])
    expect(find('Last date for calls: 91-98-47012345')).toEqual([])
  })
  it('"since 2019" and "founded 1998"', () => {
    expect(find('We have taught students since 2019 in Kochi')).toEqual([])
    expect(find('The institute was founded 1998 and runs courses until further notice')).toEqual([])
  })
  it('a fee with no date', () => {
    expect(find('The course fee is Rs 25000 payable till the course ends')).toEqual([])
  })
  it('a date with no end marker', () => {
    expect(find('Classes start on 1 June 2027 at the main campus')).toEqual([])
    expect(find('The batch begins 01/06/2027')).toEqual([])
    expect(find('valid from 1 June 2027')).toEqual([])
  })
  it('impossible dates', () => {
    expect(find('valid till 31 February 2027')).toEqual([])
    expect(find('valid till 32/01/2027')).toEqual([])
    expect(find('valid till 15/13/2027')).toEqual([])
    expect(find('valid till 29 February 2027')).toEqual([])
  })
  it('a date more than 3 years ahead or more than 2 years back', () => {
    expect(find('valid till 31 March 2031')).toEqual([])
    expect(find('valid till 31 March 2024')).toEqual([])
    expect(untils('valid till 31 March 2029')).toEqual(['2029-03-31T18:29:59.999Z'])
    expect(untils('valid till 31 December 2025')).toEqual(['2025-12-31T18:29:59.999Z'])
  })
  it('empty text and text with no date', () => {
    expect(find('')).toEqual([])
    expect(find('Offer valid till stocks last')).toEqual([])
  })
  it('a word that only ends in a marker ("friends on")', () => {
    expect(find('Bring friends on 31 March 2027')).toEqual([])
  })
})

describe('several dates', () => {
  it('the same date written twice is one', () => {
    expect(untils('Valid till 31 March 2027. Remember: last date 31/03/2027.')).toEqual([END_31_MAR_2027])
  })
  it('two different end dates are both found', () => {
    expect(untils('Course A valid till 31 March 2027. Course B valid till 30 June 2027.')).toEqual([
      END_31_MAR_2027,
      '2027-06-30T18:29:59.999Z',
    ])
  })
})

describe('a date with no year that has just passed', () => {
  // NOW is 19 December 2026. 20 October is exactly 60 days back, 19 October is 61.
  it('within the last 60 days it is THIS year\'s date, already passed', () => {
    expect(untils('offer ends 10 December')).toEqual(['2026-12-10T18:29:59.999Z'])
    expect(untils('offer ends 20 October')).toEqual(['2026-10-20T18:29:59.999Z'])
  })
  it('61 days back or more it is the next occurrence', () => {
    expect(untils('offer ends 19 October')).toEqual(['2027-10-19T18:29:59.999Z'])
    expect(untils('offer ends 10 September')).toEqual(['2027-09-10T18:29:59.999Z'])
  })
  it('works across New Year: 28 December seen on 10 January is last year\'s', () => {
    expect(untils('offer ends 28 December', KOLKATA, new Date('2027-01-10T04:30:00.000Z'))).toEqual(['2026-12-28T18:29:59.999Z'])
  })
  it('a date still to come is unchanged', () => {
    expect(untils('valid till 31 March')).toEqual([END_31_MAR_2027])
  })
})

describe('very long runs of spaces (ReDoS)', () => {
  const N = 100_000
  const cases: Array<[string, string]> = [
    ['spaces after "March 5"', `valid till March 5${' '.repeat(N)}`],
    ['newlines after "March 5"', `valid till March 5${'\n'.repeat(N)}`],
    ['spaces and newlines mixed after "March 5"', `valid till March 5${' \n'.repeat(N / 2)}`],
    ['spaces then a comma after "March 5"', `valid till March 5${' '.repeat(N)},${' '.repeat(N)}x`],
    ['spaces after "5 March"', `valid till 5 March${' '.repeat(N)}`],
    ['spaces between day and month', `valid till 5${' '.repeat(N)}x`],
    ['spaces after a marker', `valid till${' '.repeat(N)}x`],
    ['many "March 5 " in a row', 'valid till March 5 '.repeat(N / 20)],
    ['many "5 -" in a row', 'valid till ' + '5 - '.repeat(N / 4)],
    ['dashes after a day', `valid till 5${'-'.repeat(N)}x`],
    ['a long run of digits', `valid till ${'1'.repeat(N)}`],
    ['thousands of different dates', Array.from({ length: 3000 }, (_, i) => `valid till ${(i % 28) + 1}/${(i % 12) + 1}/${2026 + (i % 3)}`).join('\n')],
    ['commas after "March 5"', `valid till March 5${','.repeat(N)}`],
    ['spaces after a date and before a marker', `31/03/2027${' '.repeat(N)}x`],
  ]
  it.each(cases)('%s finishes in under 200 ms', (_name, text) => {
    const t0 = performance.now()
    find(text)
    expect(performance.now() - t0).toBeLessThan(200)
  })
  it('still reads the date when the spaces are squeezed', () => {
    expect(untils(`valid till March 31 ${' '.repeat(50)} 2027`)).toEqual([END_31_MAR_2027])
    expect(untils('valid till   March 31   ,   2027')).toEqual([END_31_MAR_2027])
  })
})

import { describe, expect, it } from 'vitest'
import { dueFromPromise, hasTimeWord, parsePromise, promiseTitle } from './promise-words'

/**
 * Lead AI step 3, part B: a customer's own time-bound promise ("I'll pay on
 * Friday", "നാളെ വരാം", "salary kittiyal 5nu varam") becomes a follow-up. The
 * pure parts: which messages are worth one small AI call, reading its
 * answer, and turning the day it names into a time in the business's zone.
 */

describe('hasTimeWord: only messages that name a time are sent to the AI', () => {
  it.each([
    'I will pay on Friday',
    'will come tomorrow morning',
    'call you back at 4pm',
    'after salary on 5th',
    'next week I will decide',
    'നാളെ വരാം',
    'വെള്ളിയാഴ്ച പണം അടയ്ക്കാം',
    'അടുത്ത ആഴ്ച തീരുമാനം പറയാം',
    'naale varaam',
    'salary kittiyal 5nu adakkam',
    'velliyazhcha varam',
    'will send docs on 24/12',
  ])('yes: %s', (text) => expect(hasTimeWord(text)).toBe(true))

  it.each(['ok thanks', 'what is the fee?', 'ശരി', 'Send me the brochure', '', 'hmm'])('no: %s', (text) =>
    expect(hasTimeWord(text)).toBe(false),
  )
})

describe('parsePromise', () => {
  it('reads a found promise', () => {
    expect(parsePromise('{"found":true,"kind":"pay","what":"pay the course fee","date":"2026-12-25","time":"11:00"}')).toEqual({
      kind: 'pay', what: 'pay the course fee', date: '2026-12-25', time: '11:00',
    })
  })

  it('takes JSON out of surrounding text and a missing time', () => {
    expect(parsePromise('Here: {"found":true,"kind":"visit","what":"visit the showroom","date":"2026-12-24","time":null}')).toMatchObject({
      kind: 'visit', date: '2026-12-24', time: null,
    })
  })

  it.each([
    ['not found', '{"found":false}'],
    ['a request for us to call them (the callback tool handles that)', '{"found":true,"kind":"call_back","what":"call them","date":"2026-12-23","time":"10:00"}'],
    ['no day', '{"found":true,"kind":"pay","what":"pay","date":null,"time":null}'],
    ['a bad date', '{"found":true,"kind":"pay","what":"pay","date":"23-12-2026","time":null}'],
    ['a bad time', '{"found":true,"kind":"pay","what":"pay","date":"2026-12-23","time":"25:00"}'],
    ['an unknown kind', '{"found":true,"kind":"dance","what":"x","date":"2026-12-23","time":null}'],
    ['no what', '{"found":true,"kind":"pay","what":"","date":"2026-12-23","time":null}'],
    ['garbage', 'sorry I cannot'],
  ])('null for %s', (_why, raw) => expect(parsePromise(raw)).toBeNull())

  it('keeps "what" short, one line and without phone numbers', () => {
    const p = parsePromise(`{"found":true,"kind":"send","what":"send the form to 9876543210\\nand more ${'x'.repeat(300)}","date":"2026-12-23","time":null}`)
    expect(p!.what.length).toBeLessThanOrEqual(100)
    expect(p!.what).not.toContain('9876543210')
    expect(p!.what).not.toContain('\n')
  })
})

describe('dueFromPromise: the day in the business zone', () => {
  const now = new Date('2026-12-22T06:00:00Z') // 11:30 in Kochi
  it('a day and time in Asia/Kolkata', () => {
    expect(dueFromPromise({ kind: 'pay', what: 'pay', date: '2026-12-25', time: '11:00' }, 'Asia/Kolkata', now)!.toISOString()).toBe('2026-12-25T05:30:00.000Z')
  })
  it('no time: 10 in the morning of that day', () => {
    expect(dueFromPromise({ kind: 'visit', what: 'visit', date: '2026-12-24', time: null }, 'Asia/Kolkata', now)!.toISOString()).toBe('2026-12-24T04:30:00.000Z')
  })
  it('today with no time, already past 10: later today, not in the past', () => {
    const d = dueFromPromise({ kind: 'visit', what: 'visit', date: '2026-12-22', time: null }, 'Asia/Kolkata', now)!
    expect(d.getTime()).toBeGreaterThan(now.getTime())
    expect(d.toISOString().slice(0, 10)).toBe('2026-12-22')
  })
  it('a time that has passed is no follow-up', () => {
    expect(dueFromPromise({ kind: 'pay', what: 'pay', date: '2026-12-20', time: '10:00' }, 'Asia/Kolkata', now)).toBeNull()
  })
  it('more than a year away is no follow-up', () => {
    expect(dueFromPromise({ kind: 'pay', what: 'pay', date: '2028-01-05', time: null }, 'Asia/Kolkata', now)).toBeNull()
  })
})

describe('promiseTitle', () => {
  it('says it is the customer who promised', () => {
    expect(promiseTitle({ kind: 'pay', what: 'pay the course fee', date: '2026-12-25', time: null })).toBe('Customer said they would pay the course fee')
  })
})

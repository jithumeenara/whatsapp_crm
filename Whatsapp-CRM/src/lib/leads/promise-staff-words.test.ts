import { describe, expect, it } from 'vitest'
import { readPromiseAnswer, STAFF_PROMISE_KINDS, staffPromiseSystemPrompt, staffPromiseTitle } from './promise-words'

/**
 * Lead AI step 3, part C, pure parts: the AI reads the newest TEAM message
 * ("Us" line) for a promise the team made to the customer, with a day.
 */
describe('team promise answer', () => {
  const ans = (kind: string) => JSON.stringify({ found: true, kind, what: 'call back with the price', date: '2026-12-25', time: '16:00' })

  it('accepts the team kinds, and the customer kinds stay as they were', () => {
    expect(readPromiseAnswer(ans('call'), STAFF_PROMISE_KINDS)).toMatchObject({ status: 'promise', value: { kind: 'call', time: '16:00' } })
    expect(readPromiseAnswer(ans('call'))).toEqual({ status: 'none' })
    expect(readPromiseAnswer(ans('pay'), STAFF_PROMISE_KINDS)).toEqual({ status: 'none' })
  })

  it('the title says who promised what', () => {
    expect(staffPromiseTitle({ kind: 'call', what: 'call back with the price', date: '2026-12-25', time: null }))
      .toBe('You told the customer you would call back with the price')
  })

  it('the prompt reads the last "Us" line and names what is not a promise', () => {
    const p = staffPromiseSystemPrompt()
    expect(p).toMatch(/LAST "Us" line|last "Us" line/i)
    expect(p).toMatch(/opening hours|office hours/i)
    expect(p).toMatch(/already (booked|confirmed)/i)
    expect(p).toMatch(/restat/i)
    expect(p).toMatch(/customer/i)
    for (const k of STAFF_PROMISE_KINDS) expect(p).toContain(k)
  })
})

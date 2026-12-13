import { describe, expect, it } from 'vitest'
import * as perf from './performance'

// The dashboard window is a rolling N days ending today; Reports says
// "This week". The label must not read like a calendar week.
describe('windowLabel', () => {
  it('says plainly that it is the last N days counted back from today', () => {
    expect((perf as any).windowLabel(7)).toBe('Last 7 days, counted back from today')
    expect((perf as any).windowLabel(1)).toBe('Today')
  })
})
describe('callsNote', () => {
  it('names the date calls are counted from, in the business zone', () => {
    expect((perf as any).callsNote('2026-12-10T20:00:00.000Z', 'Asia/Kolkata')).toBe('Calls are counted from 11 Dec, when call recording started.')
    expect((perf as any).callsNote(null, 'Asia/Kolkata')).toBeNull()
  })
})

describe('callsNote, more', () => {
  it('says when no call has been recorded yet, like Reports', () => {
    expect((perf as any).callsNote(null, 'Asia/Kolkata', true)).toBe('No calls recorded yet. Calls logged on a lead page are counted from now on.')
  })
})

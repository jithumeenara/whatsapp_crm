import { describe, expect, it } from 'vitest'
import { customerHoursBlock, customerHoursState, parseCustomerHours } from './customer-hours'
import { styleCorrection, styleIssues } from './reply-style'

// The Hospital chat (2026-12-19): at 8:25 PM the assistant agreed to a
// General Medicine appointment "today" — OP had closed hours earlier. With
// the business's customer hours set, code now knows it is closed for the
// rest of the day and flags a reply that agrees to today.

const op = parseCustomerHours({
  timezone: 'Asia/Kolkata',
  week: {
    mon: { mode: 'full', from: '09:00', to: '13:00' },
    tue: { mode: 'full', from: '09:00', to: '13:00' },
    wed: { mode: 'full', from: '09:00', to: '13:00' },
    thu: { mode: 'full', from: '09:00', to: '13:00' },
    fri: { mode: 'full', from: '09:00', to: '13:00' },
    sat: { mode: 'full', from: '09:00', to: '13:00' },
    sun: { mode: 'off', from: '09:00', to: '13:00' },
  },
})!

// Saturday 19 Dec 2026, 8:25 PM in Kerala.
const evening = new Date('2026-12-19T14:55:00Z')
// Saturday 10:30 AM in Kerala.
const morning = new Date('2026-12-19T05:00:00Z')
// Friday 7:30 AM in Kerala: closed, but opens later today.
const early = new Date('2026-12-18T02:00:00Z')

const ctx = (closedUntil: string | null, customerMessage = 'can I come today?') => ({ customerMessage, newSession: false, closedUntil })

describe('customer hours state', () => {
  it('evening: closed for the rest of today, opens again on Monday (Sunday is off)', () => {
    const s = customerHoursState(op, evening)!
    expect(s.open).toBe(false)
    expect(s.closedRestOfToday).toBe(true)
    expect(s.next).toBe('Monday 9:00 AM')
  })

  it('morning: open, until 1:00 PM', () => {
    const s = customerHoursState(op, morning)!
    expect(s.open).toBe(true)
    expect(s.closesAt).toBe('1:00 PM')
    expect(s.closedRestOfToday).toBe(false)
  })

  it('early morning: closed now but opens later today, so "today" is fine', () => {
    const s = customerHoursState(op, early)!
    expect(s.open).toBe(false)
    expect(s.closedRestOfToday).toBe(false)
    expect(s.next).toBe('today 9:00 AM')
  })

  it('no hours set: nothing is said and nothing is checked', () => {
    expect(customerHoursState(null, evening)).toBeNull()
    expect(parseCustomerHours({ week: 'x' })).toBeNull()
  })

  it('the prompt block says it is closed now, when it opens, and never to agree outside the hours', () => {
    const block = customerHoursBlock(customerHoursState(op, evening)!)
    expect(block).toMatch(/^HOURS FOR CUSTOMERS/)
    expect(block).toMatch(/Closed now/)
    expect(block).toMatch(/Monday 9:00 AM/)
    expect(block).toMatch(/Never agree to a visit, appointment or service outside these hours/)
  })
})

describe('a reply that agrees to today while closed for the day', () => {
  it('is flagged in English, Manglish and Malayalam', () => {
    for (const reply of [
      'Sure, you can come today to the General Medicine OP. Your name please?',
      'Innu varaam, OP-yil consult cheyyaam.',
      'ഇന്ന് തന്നെ General Medicine ഡോക്ടറെ കാണാൻ വരാം.',
    ]) {
      expect(styleIssues(reply, ctx('Monday 9:00 AM')), reply).toContain('today_when_closed')
    }
  })

  it('is not flagged when the reply says it is closed or offers the next opening', () => {
    for (const reply of [
      'OP is closed now. It opens again on Monday at 9:00 AM — shall I note that?',
      'ഇന്ന് OP അടച്ചു. തിങ്കളാഴ്ച രാവിലെ 9 മുതൽ ഡോക്ടറെ കാണാം.',
      'Innu OP close aayi, Monday raavile 9 manikku varaam.',
    ]) {
      expect(styleIssues(reply, ctx('Monday 9:00 AM')), reply).not.toContain('today_when_closed')
    }
  })

  it('is never flagged while open or with no hours', () => {
    expect(styleIssues('Sure, you can come today.', ctx(null))).not.toContain('today_when_closed')
    expect(styleIssues('Sure, you can come today.', { customerMessage: 'x', newSession: false })).not.toContain('today_when_closed')
  })

  it('the correction names the next opening', () => {
    expect(styleCorrection(['today_when_closed'], { closedUntil: 'Monday 9:00 AM' })).toMatch(/closed for the rest of today.*Monday 9:00 AM/)
  })
})

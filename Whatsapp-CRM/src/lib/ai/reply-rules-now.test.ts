/**
 * Bug (live test, SP Fort, Sun 27 Dec 2026 at 4:02 pm): asked "is there a
 * Paediatrics OP this Sunday?", the assistant gave the 11:00–1:00 Sunday OP
 * and offered to book it "for today" — three hours after it had ended. The
 * prompt told the model the date and weekday but never the time, so it
 * could not tell an OP still to come from one already over. Any industry:
 * a class, a showroom slot, a counter that closes at noon.
 */
import { describe, expect, it } from 'vitest'
import { businessNowBlock } from './reply-rules'

describe('businessNowBlock gives the time as well as the day', () => {
  it('says the local time, so a slot earlier today reads as over', () => {
    // 10:32 UTC = 4:02 pm in Kolkata, Sunday 27 Dec 2026.
    const block = businessNowBlock('Asia/Kolkata', new Date('2026-12-27T10:32:00Z'))
    expect(block).toContain('Today is Sunday, 2026-12-27')
    expect(block).toContain('4:02 PM')
    expect(block).toMatch(/earlier today has already passed/i)
  })

  it('uses the business zone, not the server clock, across midnight', () => {
    // 18:45 UTC on the 27th is 12:15 am on Monday the 28th in Kolkata.
    const block = businessNowBlock('Asia/Kolkata', new Date('2026-12-27T18:45:00Z'))
    expect(block).toContain('Today is Monday, 2026-12-28')
    expect(block).toContain('12:15 AM')
  })

  it('keeps the time as the last line (it changes every minute; cache order)', () => {
    const block = businessNowBlock('Asia/Kolkata', new Date('2026-12-27T10:32:00Z'))
    const lines = block.split('\n')
    expect(lines[lines.length - 1]).toContain('4:02 PM')
    expect(lines[0]).not.toContain('4:02 PM')
  })

  it('stays empty for an unusable zone', () => {
    expect(businessNowBlock('Not/AZone', new Date('2026-12-27T10:32:00Z'))).toBe('')
  })
})

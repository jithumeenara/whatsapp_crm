import { describe, expect, it } from 'vitest'
import { cleanLine, detectHandoverLanguage, handoverMessage, HANDOVER_TEMPLATES, looksLikeQuestion, maskForAsk, ownerReplyProblem } from './text'

describe('no phone numbers in an ask', () => {
  it('long numbers become …1234, short ones stay', () => {
    expect(maskForAsk('Call me on +91 98470 12345 or 9847012345')).toBe('Call me on …2345 or …2345')
    expect(maskForAsk('Batch 2026 starts 12 Jan, fee 45000')).toBe('Batch 2026 starts 12 Jan, fee 45000')
    expect(maskForAsk('Aadhaar 2345 6789 0123')).not.toMatch(/2345 6789/)
  })
  it('cleanLine masks, collapses spaces and cuts', () => {
    expect(cleanLine('a\n\n b   9847012345', 100)).toBe('a b …2345')
    expect(cleanLine('x'.repeat(50), 10)).toHaveLength(10)
  })
})

describe('is it a question', () => {
  it.each([
    ['What is the fee?', true], ['fee ethra aanu', true], ['ഫീസ് എത്രയാണ്', true], ['Do you have hostel', true],
    ['क्या हॉस्टल है', true], ['Thanks, ok', false], ['ok', false], ['I will come tomorrow', false],
  ])('%s -> %s', (t, expected) => expect(looksLikeQuestion(t)).toBe(expected))
})

describe('language of the fixed hand-over message', () => {
  it('picks the script, then Manglish, then English', () => {
    expect(detectHandoverLanguage(['ഫീസ് എത്രയാണ്'])).toBe('ml')
    expect(detectHandoverLanguage(['कोर्स की फीस क्या है'])).toBe('hi')
    expect(detectHandoverLanguage(['கட்டணம் என்ன'])).toBe('ta')
    expect(detectHandoverLanguage(['fee ethra aanu sir'])).toBe('manglish')
    expect(detectHandoverLanguage(['what is the fee'])).toBe('en')
    expect(detectHandoverLanguage([])).toBe('en')
  })
  it('fills the agent’s first name into a fixed text for every language', () => {
    for (const lang of Object.keys(HANDOVER_TEMPLATES) as Array<keyof typeof HANDOVER_TEMPLATES>) {
      const t = handoverMessage(lang, 'Ravi')
      expect(t).toContain('Ravi')
      expect(t).not.toContain('{name}')
    }
    expect(handoverMessage('en', null)).toBe('A colleague from our team will help you shortly.')
  })
})

describe('an owner’s typed answer', () => {
  it('refuses Aadhaar numbers and one-time codes, empty and long text; allows prices', () => {
    expect(ownerReplyProblem('The fee is Rs 45,000.')).toBeNull()
    expect(ownerReplyProblem('Send to 2345 6789 0123')).toMatch(/Aadhaar/)
    expect(ownerReplyProblem('your OTP is 482913')).toMatch(/one-time code/)
    expect(ownerReplyProblem('  ')).toMatch(/Write/)
    expect(ownerReplyProblem('x'.repeat(1001))).toMatch(/too long/)
    expect(ownerReplyProblem('Pin code 682001 is our area')).toBeNull()
  })
})

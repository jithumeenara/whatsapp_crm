import { describe, expect, it } from 'vitest'

// Step 7d-1: the model only says the customer wants to book; it never writes a time.
import { assessSystemPrompt, parseAssessment } from './assess'
import { DEFAULT_ACCURACY_RULES } from '@/lib/ai/accuracy-rules'

const rules = DEFAULT_ACCURACY_RULES
const base = { wantDraft: true, accuracyBlock: '', firstName: 'Anu' }

describe('booking in the assessment', () => {
  it('booking on: the prompt asks for "wants" and still forbids writing a time', () => {
    const p = assessSystemPrompt({ ...base, booking: true })
    expect(p).toMatch(/"wants"/)
    expect(p).toMatch(/NEVER write a price, fee, amount, date or time/)
    // A reply to what they asked, not a "just checking in" follow-up.
    expect(p).toMatch(/reply to the customer's last message/i)
    expect(p).not.toMatch(/short follow-up message/)
  })

  it('booking off: the prompt is what it always was', () => {
    expect(assessSystemPrompt({ ...base, booking: false })).toBe(assessSystemPrompt(base))
    expect(assessSystemPrompt(base)).not.toMatch(/"wants"/)
  })

  it('"wants":"booking" is read; anything else is none', () => {
    const j = (w: unknown) => JSON.stringify({ score: 'hot', reason: 'Asked to visit.', language: 'English', draft: 'Would you like to visit?', wants: w })
    expect(parseAssessment(j('booking'), rules, true)?.wants).toBe('booking')
    expect(parseAssessment(j('none'), rules, true)?.wants ?? null).toBeNull()
    expect(parseAssessment(j('pay me'), rules, true)?.wants ?? null).toBeNull()
  })

  it('a draft that writes a time itself is still dropped', () => {
    const raw = JSON.stringify({ score: 'hot', reason: 'Asked to visit.', language: 'English', draft: 'Come at 10:30 tomorrow', wants: 'booking' })
    expect(parseAssessment(raw, rules, true)?.draft).toBeNull()
  })
})

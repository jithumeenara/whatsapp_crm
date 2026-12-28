import { describe, expect, it } from 'vitest'

// Step 7d-2: the model only says the customer wants to pay, and for what. It never gives the amount.
import { assessSystemPrompt, parseAssessment } from './assess'
import { DEFAULT_ACCURACY_RULES } from '@/lib/ai/accuracy-rules'

const rules = DEFAULT_ACCURACY_RULES
const base = { wantDraft: true, accuracyBlock: '', firstName: 'Anu' }
const j = (o: Record<string, unknown>) => JSON.stringify({ score: 'hot', reason: 'Asked how to pay.', language: 'English', draft: 'Sure, I will send it.', ...o })

describe('payment in the assessment', () => {
  it('payment on: the prompt asks for "wants" and "item", and never for an amount', () => {
    const p = assessSystemPrompt({ ...base, payment: true })
    expect(p).toMatch(/"wants":"payment\|none"/)
    expect(p).toMatch(/"item"/)
    expect(p).toMatch(/never write the amount/i)
  })

  it('booking and payment on together: one question with both', () => {
    const p = assessSystemPrompt({ ...base, booking: true, payment: true })
    expect(p).toMatch(/"wants":"booking\|payment\|none"/)
  })

  it('payment needs a draft to be asked at all', () => {
    expect(assessSystemPrompt({ ...base, wantDraft: false, payment: true })).toBe(assessSystemPrompt({ ...base, wantDraft: false }))
  })

  it('"wants":"payment" and its item are read only when payment was asked', () => {
    const raw = j({ wants: 'payment', item: '  GNM nursing   course fee ' })
    expect(parseAssessment(raw, rules, true, { payment: true })).toMatchObject({ wants: 'payment', item: 'GNM nursing course fee' })
    expect(parseAssessment(raw, rules, true)?.wants ?? null).toBeNull()
    expect(parseAssessment(raw, rules, true)?.item ?? null).toBeNull()
  })

  it('payment without an item is not a payment', () => {
    expect(parseAssessment(j({ wants: 'payment', item: '' }), rules, true, { payment: true })?.wants ?? null).toBeNull()
    expect(parseAssessment(j({ wants: 'payment' }), rules, true, { payment: true })?.wants ?? null).toBeNull()
  })

  it('an item is kept short', () => {
    const a = parseAssessment(j({ wants: 'payment', item: 'x'.repeat(300) }), rules, true, { payment: true })
    expect(a?.item?.length).toBeLessThanOrEqual(80)
  })
})

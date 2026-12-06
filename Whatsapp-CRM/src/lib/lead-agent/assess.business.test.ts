import { describe, expect, it } from 'vitest'
import { assessSystemPrompt } from './assess'

const ACCURACY = 'ACCURACY RULES: never state a price.'
const BUSINESS = 'BUSINESS PREFERENCES (written by the business owner). Push the weekend batch.'

describe('the business block comes last, after every locked rule', () => {
  it('after the accuracy block and after "Use only facts in the chat"', () => {
    const p = assessSystemPrompt({ wantDraft: true, accuracyBlock: ACCURACY, firstName: 'Anu', businessBlock: BUSINESS })
    const at = (t: string) => p.indexOf(t)
    expect(at(BUSINESS)).toBeGreaterThan(at(ACCURACY))
    expect(at(BUSINESS)).toBeGreaterThan(at('Use only facts in the chat'))
    expect(p.endsWith(BUSINESS)).toBe(true)
  })
  it('without a business block the prompt is exactly what it was', () => {
    const a = assessSystemPrompt({ wantDraft: false, accuracyBlock: ACCURACY, firstName: null })
    const b = assessSystemPrompt({ wantDraft: false, accuracyBlock: ACCURACY, firstName: null, businessBlock: '' })
    expect(a).toBe(b)
    expect(a.endsWith('Use only facts in the chat. Never invent details.')).toBe(true)
    expect(a).toContain(ACCURACY)
  })
})

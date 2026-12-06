import { describe, expect, it } from 'vitest'
import { CANDIDATE_CHARS, queryCentredWindow } from './rerank'

/**
 * The re-ranker used to read only the first 400 characters of each
 * candidate, so a long passage whose answer sat in its third paragraph was
 * judged on its opening. It now reads the stretch with the most question
 * words in it.
 */

const filler = (word: string, n: number) => `${word} `.repeat(n)

describe('queryCentredWindow', () => {
  it('a short passage goes whole', () => {
    expect(queryCentredWindow('Fee: 4,500 rupees.', 'fee')).toBe('Fee: 4,500 rupees.')
  })

  it('a long passage is cut to the part that holds the question words, not its opening', () => {
    const passage = `Gold loan programme. ${filler('intro', 200)}The refund policy: fees are refunded within 7 days of cancellation. ${filler('outro', 100)}`
    const part = queryCentredWindow(passage, 'what is the refund policy for fees')
    expect(part.length).toBeLessThanOrEqual(CANDIDATE_CHARS)
    expect(part).toContain('refund policy: fees are refunded within 7 days')
    // The passage's opening line stays in front, so the model sees what it is.
    expect(part.startsWith('Gold loan programme.')).toBe(true)
  })

  it('the opening is used when it already holds the answer (ties keep the earliest window)', () => {
    const passage = `Refund policy: refunds within 7 days. ${filler('other', 300)}`
    const part = queryCentredWindow(passage, 'refund policy')
    expect(part.startsWith('Refund policy: refunds within 7 days.')).toBe(true)
    expect(part.length).toBeLessThanOrEqual(CANDIDATE_CHARS)
  })

  it('finds Malayalam and Manglish word endings (prefix match)', () => {
    const passage = `${filler('അടിസ്ഥാന വിവരങ്ങൾ', 80)}ഫീസിൽ ഇളവ് ഉണ്ട്: ഒക്ടോബറിൽ അടയ്ക്കുന്നവർക്ക് ഫീസിൽ 10 ശതമാനം കുറവ്. ${filler('അവസാനം', 80)}`
    const part = queryCentredWindow(passage, 'ഫീസിൽ ഇളവ് ഒക്ടോബർ')
    expect(part).toContain('ഫീസിൽ ഇളവ് ഉണ്ട്')
    const manglish = `${filler('intro', 200)}The courses are listed. Fees for MDP are 9000. ${filler('outro', 100)}`
    expect(queryCentredWindow(manglish, 'fee for mdp')).toContain('Fees for MDP are 9000')
  })

  it('a question with no usable words falls back to the opening', () => {
    const passage = filler('abc', 400)
    expect(queryCentredWindow(passage, '? !')).toBe(passage.trim().slice(0, CANDIDATE_CHARS))
  })
})

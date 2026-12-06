import { describe, expect, it } from 'vitest'
import { clusterQuestions, gapScore, normaliseQuestion, questionTokens, tokenOverlap, tokenSetOverlap, topicHealth, type QuestionEvent } from './cluster'

const at = (d: number) => new Date(Date.UTC(2026, 10, d))
const ev = (text: string, outcome: QuestionEvent['outcome'] = 'weak', day = 1, reason?: string): QuestionEvent => ({ text, at: at(day), outcome, reason })

describe('normaliseQuestion', () => {
  it('lower-cases and drops punctuation but keeps other scripts', () => {
    expect(normaliseQuestion("  What's  the FEE?? ")).toBe('what s the fee')
    expect(normaliseQuestion('ഫീസ് എത്രയാണ്?')).toBe('ഫീസ് എത്രയാണ്')
  })
  it('stems simple plurals and drops filler words', () => {
    expect(questionTokens('what are the fees please')).toEqual(['fee'])
  })
})

describe('clusterQuestions', () => {
  it('groups spelling variants of one question into one topic', () => {
    const c = clusterQuestions([
      ev('What is the fee for MBA?'),
      ev('mba fee please'),
      ev('MBA fees'),
      ev('hostel timing'),
    ])
    expect(c).toHaveLength(2)
    expect(c[0].total).toBe(3)
    expect(c[1].label).toBe('hostel timing')
  })

  it('keeps different topics apart', () => {
    const c = clusterQuestions([ev('how to pay fees online'), ev('where is the campus located')])
    expect(c).toHaveLength(2)
  })

  it('counts outcomes, reasons and the latest ask per topic', () => {
    const [c] = clusterQuestions([
      ev('refund policy', 'answered', 1),
      ev('Refund policy?', 'weak', 3),
      ev('refund policy', 'handover', 2, 'unsupported_details'),
    ])
    expect(c).toMatchObject({ total: 3, answered: 1, weak: 1, handovers: 1, reasons: ['unsupported_details'] })
    expect(c.last_asked).toEqual(at(3))
    expect(gapScore(c)).toBe(2)
  })

  it('ignores empty text and is stable for empty input', () => {
    expect(clusterQuestions([])).toEqual([])
    expect(clusterQuestions([ev('   '), ev('???')])).toEqual([])
  })

  it('labels a topic with its commonest spelling', () => {
    const [c] = clusterQuestions([ev('fee structure'), ev('fee structure'), ev('fees structure')])
    expect(c.label).toBe('fee structure')
  })
})

describe('topicHealth', () => {
  it('reports resolution and handover shares, skipping one-off topics', () => {
    const clusters = clusterQuestions([
      ev('exam dates', 'answered'), ev('exam dates', 'answered'), ev('exam dates', 'answered'), ev('exam dates', 'handover'),
      ev('something rare', 'weak'),
    ])
    const h = topicHealth(clusters)
    expect(h).toHaveLength(1)
    expect(h[0].resolution_rate).toBeCloseTo(0.75)
    expect(h[0].handover_rate).toBeCloseTo(0.25)
  })
})

describe('Manglish filler words', () => {
  it('drops the question words of Malayalam written in Latin letters', () => {
    expect(questionTokens('fee ethra aanu')).toEqual(['fee'])
    expect(questionTokens('hostel fee enthanu undo')).toEqual(['hostel', 'fee'])
    expect(questionTokens('ഫീസ് എത്ര ആണ്')).toEqual(['ഫീസ്'])
  })

  it('puts "fee etra", "fee enthanu" and "fee aano" in one topic, and keeps hostel apart', () => {
    const c = clusterQuestions([ev('fee etra'), ev('fee enthanu'), ev('fee aano'), ev('hostel enthanu')])
    expect(c).toHaveLength(2)
    expect(c[0].total).toBe(3)
  })
})

describe('containment no longer joins a longer question with a new topic', () => {
  it('keeps "mba fee" and "mba fee last date" apart', () => {
    const c = clusterQuestions([ev('mba fee'), ev('mba fee last date')])
    expect(c).toHaveLength(2)
    expect(tokenOverlap(questionTokens('mba fee'), questionTokens('mba fee last date'))).toBeLessThan(0.6)
  })

  it('still joins a question that adds one word to a longer one, or only reorders', () => {
    expect(clusterQuestions([ev('mba course fee structure'), ev('mba fee structure')])).toHaveLength(1)
    expect(clusterQuestions([ev('fee mba'), ev('mba fee')])).toHaveLength(1)
  })

  it('does not count two extra words as contained, even when every short word is inside', () => {
    const short = new Set(['mba', 'fee'])
    expect(tokenSetOverlap(short, new Set(['mba', 'fee', 'last', 'date']))).toBeLessThan(0.6)
    expect(tokenSetOverlap(short, new Set(['mba', 'fee', 'last']))).toBeGreaterThanOrEqual(0.6)
  })
})

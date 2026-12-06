import { describe, expect, it } from 'vitest'
import { findDisagreements, MAX_COMPARISONS, numbersIn, type KnowledgePiece } from './contradictions'

const qa = (id: string, q: string, a: string, extra: Partial<KnowledgePiece> = {}): KnowledgePiece => ({
  entryId: id, entryName: `Entry ${id}`, kind: 'qa', subject: q, body: a, ...extra,
})

describe('numbersIn', () => {
  it('reads prices and dates, without commas, ignoring single digits', () => {
    expect(numbersIn('Fee is Rs 10,400 from 15 June, step 3')).toEqual(['10400', '15'])
  })
})

describe('findDisagreements', () => {
  it('flags the same question answered with different prices', () => {
    const d = findDisagreements([
      qa('a', 'What is the MBA course fee?', 'The fee is Rs 10,400 per year.'),
      qa('b', 'MBA course fee?', 'The fee is Rs 12,000 per year.'),
    ])
    expect(d).toHaveLength(1)
    expect(d[0].differing).toEqual(expect.arrayContaining(['10400', '12000']))
  })

  it('flags two text chunks with the same words and a different date', () => {
    const d = findDisagreements([
      { entryId: 'a', entryName: 'Brochure', kind: 'chunk', subject: 'Admission closing date for the MBA programme is 15 June', body: 'Admission closing date for the MBA programme is 15 June' },
      { entryId: 'b', entryName: 'Website', kind: 'chunk', subject: 'Admission closing date for the MBA programme is 30 June', body: 'Admission closing date for the MBA programme is 30 June' },
    ])
    expect(d).toHaveLength(1)
    expect(d[0].differing).toEqual(['15', '30'])
  })

  it('leaves agreeing answers, unrelated questions and one entry alone', () => {
    expect(findDisagreements([
      qa('a', 'What is the MBA course fee?', 'Rs 10,400'),
      qa('b', 'MBA course fee?', 'It costs Rs 10,400 a year'),
    ])).toEqual([])
    expect(findDisagreements([
      qa('a', 'What is the MBA course fee?', 'Rs 10,400'),
      qa('b', 'Where is the hostel located?', 'Rs 12,000 deposit'),
    ])).toEqual([])
    expect(findDisagreements([
      qa('a', 'What is the MBA course fee?', 'Rs 10,400'),
      qa('a', 'MBA course fee?', 'Rs 12,000'),
    ])).toEqual([])
  })

  it('ignores a longer answer that only adds figures', () => {
    expect(findDisagreements([
      qa('a', 'What is the MBA course fee?', 'Rs 10,400'),
      qa('b', 'MBA course fee?', 'Rs 10,400 plus hostel Rs 5,000'),
    ])).toEqual([])
  })

  it('ignores entries whose valid periods do not overlap', () => {
    expect(findDisagreements([
      qa('a', 'What is the MBA course fee?', 'Rs 10,400', { effectiveUntil: new Date('2026-03-31') }),
      qa('b', 'MBA course fee?', 'Rs 12,000', { effectiveFrom: new Date('2026-06-01') }),
    ])).toEqual([])
  })

  it('does not match questions that name different numbers', () => {
    expect(findDisagreements([
      qa('a', 'What is the fee for batch 2025?', 'Rs 10,400'),
      qa('b', 'What is the fee for batch 2026?', 'Rs 12,000'),
    ])).toEqual([])
  })
})

describe('findDisagreements stays bounded', () => {
  it('finds the pair among many unrelated pieces, quickly', () => {
    const pieces: KnowledgePiece[] = []
    // Digits are stripped from the words that are compared, so each piece gets its own letters.
    const letters = (n: number) => { let t = ''; do { t = String.fromCharCode(97 + (n % 26)) + t; n = Math.floor(n / 26) } while (n > 0); return t }
    for (let i = 0; i < 1500; i++) {
      pieces.push(qa(`e${i}`, `topic${letters(i)} word${letters(i * 3 + 1)} item${letters(i * 7 + 2)}`, `Rs ${1000 + i}`))
    }
    pieces.push(qa('x1', 'What is the MBA course fee?', 'The fee is Rs 10,400 per year.'))
    pieces.push(qa('x2', 'MBA course fee?', 'The fee is Rs 12,000 per year.'))
    const started = Date.now()
    const d = findDisagreements(pieces.slice(-1500))
    expect(Date.now() - started).toBeLessThan(5000)
    expect(d).toHaveLength(1)
  })

  it('stops comparing after its budget instead of running without limit', () => {
    // Many near-identical pieces (the worst case: every pair is compared in full).
    const pieces: KnowledgePiece[] = Array.from({ length: 1500 }, (_, i) => qa(`e${i}`, 'MBA course fee structure details', `Rs ${10_000 + i}`))
    const started = Date.now()
    const d = findDisagreements(pieces, 5)
    expect(Date.now() - started).toBeLessThan(8000)
    expect(d.length).toBeLessThanOrEqual(5)
    expect(MAX_COMPARISONS).toBeGreaterThan(0)
  })
})

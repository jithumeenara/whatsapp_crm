import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { dropAsideNotes } from './reply-asides'

describe('dropAsideNotes', () => {
  // ACSTI live 2026-12-29: an English aside under a Manglish reply.
  it('takes out a bracketed note on its own line (ACSTI live case)', () => {
    const reply =
      'Hello, ACSTI Kerala cooperative sector staff-namayulla training institute aanu. ACSTI-yil welding course-ukal labhyamalla.\n\n(Note: ACSTI provides training for personnel and staff in the co-operative sector).'
    expect(dropAsideNotes(reply)).toBe(
      'Hello, ACSTI Kerala cooperative sector staff-namayulla training institute aanu. ACSTI-yil welding course-ukal labhyamalla.',
    )
  })

  it('takes out a note in the middle and keeps the paragraphs apart', () => {
    expect(dropAsideNotes('First part.\n\n(Translation: something else)\n\nSecond part?')).toBe('First part.\n\nSecond part?')
  })

  it('knows NB and N.B., any case', () => {
    expect(dropAsideNotes('Fee is 500.\n(nb - prices may change)')).toBe('Fee is 500.')
    expect(dropAsideNotes('Fee is 500.\n(N.B. fees may change)')).toBe('Fee is 500.')
    expect(dropAsideNotes('Fee is 500.\n(N.B.: fees)')).toBe('Fee is 500.')
  })

  // Review 2026-12-29: a business asks for a disclaimer; the model words it itself.
  it('leaves a disclaimer line alone', () => {
    const r = 'Fee is 500.\n(Disclaimer: This is not medical advice.)'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('leaves a note that is part of a sentence', () => {
    const r = 'Bring your ID card (note: the original, not a copy) on the first day.'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('leaves a plain "Note:" line the business may have asked for', () => {
    const r = 'Class starts at 9.\nNote: bring your ID card.'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('leaves other bracketed lines alone', () => {
    const r = 'Timings:\n(Monday to Friday)\n9 am to 5 pm'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('never empties a reply', () => {
    const r = '(Note: no details are available.)'
    expect(dropAsideNotes(r)).toBe(r)
  })

  // Review 2026-12-29: the business may write such a line itself.
  it('keeps an aside the business wrote in its own material', () => {
    const r = 'Please come at 9.\n\n(Note: Please fast for 8 hours before the test.)'
    const material = 'Q: Fasting? A: (Note: Please fast for 8 hours  before the test.)'
    expect(dropAsideNotes(r, material)).toBe(r)
    expect(dropAsideNotes(r, 'nothing about it')).toBe('Please come at 9.')
  })

  it('keeps a line with more than one bracketed aside or text after it', () => {
    const r = 'Timings:\n(Note: bring ID) and come at 9 (sharp)'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('does not read an address as NB', () => {
    const r = 'Our shop:\n(N B Road, near bus stand)'
    expect(dropAsideNotes(r)).toBe(r)
  })

  it('works on CRLF text and italic asides', () => {
    expect(dropAsideNotes('Fee is 500.\r\n(Note: x)\r\n')).toBe('Fee is 500.')
    expect(dropAsideNotes('Fee is 500.\n_(Note: model aside)_')).toBe('Fee is 500.')
    expect(dropAsideNotes('Fee is 500.\n*(Note: model aside).*')).toBe('Fee is 500.')
  })

  it('stays fast on a long run of spaces', () => {
    const r = 'Hi.\n(note)' + ' '.repeat(200000) + 'x'
    const t = Date.now()
    dropAsideNotes(r)
    expect(Date.now() - t).toBeLessThan(500)
  })

  it('is used on the first draft and on every second draft', () => {
    const src = readFileSync(path.join(__dirname, 'customer-pipeline.ts'), 'utf8')
    expect(src).toMatch(/let reply = fillRecordPlaceholders\(dropAsideNotes\(markdownToWhatsApp\(scanned\.cleanedText\), asideMaterial\)/)
    expect(src).toMatch(/const asideMaterial = \[\s*assembly\.systemPrompt,[^\]]*selected\.qaPairs[^\]]*selected\.documentChunks[^\]]*generated\.toolOutputs,\s*\]\.join/)
    expect(src).toMatch(/return fillRecordPlaceholders\(dropAsideNotes\(markdownToWhatsApp\(scanActionTokens\(withoutHistoryMarkers\(again\.reply\)\)\.cleanedText\), asideMaterial\)/)
  })
})

import { describe, expect, it } from 'vitest'
import { markdownToWhatsApp } from './markdown-to-whatsapp'

// Bug (Hospital chat, 2026-12-19): the reply showed
// "**ഒരു കാര്യം ചോദിക്കട്ടെ, ഈ ബുദ്ധിമുട്ടുകൾ തുടങ്ങിയിട്ട് എത്ര ദിവസമായി?"
// with the two stars on the customer's phone. The model opened bold and
// never closed it; only *paired* **…** was converted, so a lone "**" went
// out as it was. Any business, any language.

describe('markdownToWhatsApp — a "**" that is never closed', () => {
  it.each([
    ['**ഒരു കാര്യം ചോദിക്കട്ടെ, ഈ ബുദ്ധിമുട്ടുകൾ തുടങ്ങിയിട്ട് എത്ര ദിവസമായി?', 'ഒരു കാര്യം ചോദിക്കട്ടെ, ഈ ബുദ്ധിമുട്ടുകൾ തുടങ്ങിയിട്ട് എത്ര ദിവസമായി?'],
    ['Thanks!\n\n**Would you like to book today?', 'Thanks!\n\nWould you like to book today?'],
    ['Price is 500** per month.', 'Price is 500 per month.'],
  ])('drops the stray stars: %s', (input, expected) => {
    expect(markdownToWhatsApp(input)).toBe(expected)
  })

  it('still turns a closed **pair** into WhatsApp bold', () => {
    expect(markdownToWhatsApp('Fee is **₹500** only. **Book now?')).toBe('Fee is *₹500* only. Book now?')
  })

  it('leaves single-star WhatsApp bold alone', () => {
    expect(markdownToWhatsApp('*Timings:* 9 am to 5 pm')).toBe('*Timings:* 9 am to 5 pm')
  })
})

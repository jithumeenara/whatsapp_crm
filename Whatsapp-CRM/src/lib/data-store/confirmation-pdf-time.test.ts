import { describe, expect, it } from 'vitest'
import { buildConfirmationPdf } from './confirmation-pdf'
import { buildPdfModel } from './confirmation-data'
import { formStrings } from '@/components/data/form-strings'

const model = () =>
  buildPdfModel({
    words: formStrings('en', {}), lang: 'en', rtl: false, timeZone: 'UTC', businessName: 'Biz', businessLines: [],
    title: null, message: null, fields: [{ key: 'name', type: 'text', label: 'Name' } as never], optionText: (_k, v) => v,
    groupLabel: null, groupKeys: [], nameKey: null, summaryKeys: [], personKeys: [], showTime: false,
    reference: 'REG-AAAA', submittedAt: null, rows: [{ name: 'Anu' }],
  })

describe('the PDF time limit', () => {
  it('counts the drawing too, not only the writing out (bug found in review)', async () => {
    await expect(buildConfirmationPdf(model(), null, { timeoutMs: -1 })).rejects.toThrow(/took too long/)
  })
  it('still builds inside the limit', async () => {
    const bytes = await buildConfirmationPdf(model(), null)
    expect(bytes.subarray(0, 4).toString()).toBe('%PDF')
  })
})

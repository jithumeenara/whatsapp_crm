import { describe, expect, it } from 'vitest'
import { buildPdfModel, splitRows, type PdfModelInput, type PdfWords } from './confirmation-data'
import { buildConfirmationPdf, PDF_MAX_BYTES } from './confirmation-pdf'
import { FORM_STRINGS } from '@/components/data/form-strings'

const f = (key: string, label: string, type = 'text', columnLabel?: string) => ({ key, label, type, required: false, columnLabel })
const words: PdfWords = FORM_STRINGS.en

const fields = [
  f('programme', 'Programme', 'select'),
  f('contact_phone', 'Mobile', 'phone'),
  f('aadhaar_no', 'Your 12-digit ID', 'text', 'Aadhaar number'),
  f('bank_ac', 'Bank account no', 'text'),
  f('bank_name', 'Name of bank', 'text'),
  f('secret', 'Secret', 'password'),
  f('note', 'Note', 'textarea'),
  f('name', 'Name'),
  f('age', 'Age', 'number'),
]
const row = { programme: 'Diploma', contact_phone: '+91 98765 44321', aadhaar_no: '1234 5678 9012', bank_ac: '123456789012', bank_name: 'Sample Bank', secret: 'hunter2', note: 'Hello', name: 'Anu', age: 31 }

const base = (over: Partial<PdfModelInput> = {}): PdfModelInput => ({
  words, lang: 'en', rtl: false, timeZone: 'Asia/Kolkata',
  businessName: 'Sample Academy', businessLines: ['1 Main Road'],
  title: null, message: 'Thanks', fields, optionText: (_k, v) => v,
  groupLabel: null, groupKeys: [], nameKey: null, summaryKeys: [], personKeys: [],
  showTime: true, reference: 'REG-7K2M-9QXD-R5TB', submittedAt: '2026-12-01T20:30:00Z', rows: [row], ...over,
})

describe('what the confirmation PDF may carry', () => {
  it('leaves out ID and bank questions entirely, masked or not, even when the business lists them', () => {
    const m = buildPdfModel(base({ summaryKeys: ['aadhaar_no', 'bank_ac', 'bank_name', 'programme'] }))
    const text = JSON.stringify(m)
    expect(text).not.toMatch(/9012|1234 5678|Sample Bank|Aadhaar|Bank account|Name of bank/i)
    expect(m.summary.map((s) => s.label)).toEqual(['Programme'])
  })

  it('never prints a password or the column’s own name', () => {
    const m = buildPdfModel(base())
    const text = JSON.stringify(m)
    expect(text).not.toMatch(/hunter2|Secret/)
    // The heading the form shows is used; the column's own name (columnLabel) is not.
    const withHeading = buildPdfModel(base({ fields: [f('prog', 'Your course', 'select', 'Internal programme code')], rows: [{ prog: 'Diploma' }] }))
    expect(JSON.stringify(withHeading)).toContain('Your course')
    expect(JSON.stringify(withHeading)).not.toContain('Internal programme code')
  })

  it('shows the other answers, the reference, and the time in the business zone', () => {
    const m = buildPdfModel(base())
    expect(m.summary.map((s) => [s.label, s.value])).toEqual(expect.arrayContaining([['Programme', 'Diploma'], ['Mobile', '+91 98765 44321'], ['Age', '31']]))
    expect(m.reference).toBe('REG-7K2M-9QXD-R5TB')
    // 20:30 UTC is 02:00 the next day in India, and the zone is named.
    expect(m.when).toMatch(/2 December 2026/)
    expect(m.when).toMatch(/2:00/)
  })

  it('a group lists everyone in a table, with no sensitive column', () => {
    const rows = [row, { ...row, name: 'Binu', aadhaar_no: '9999 8888 7777' }]
    const m = buildPdfModel(base({
      fields, rows, groupLabel: 'Participant', groupKeys: ['name', 'age', 'aadhaar_no'], nameKey: 'name',
      personKeys: ['age', 'aadhaar_no'],
    }))
    expect(m.people?.headers).toEqual(['#', 'Name', 'Age', 'Received'])
    expect(m.people?.rows.map((r) => r.slice(0, 3))).toEqual([['1', 'Anu', '31'], ['2', 'Binu', '31']])
    expect(JSON.stringify(m)).not.toMatch(/7777|9012/)
  })
})

describe('what the lookup page gets', () => {
  it('masks ID and bank answers and drops passwords', () => {
    const { shared } = splitRows(fields, [], [row], 'mask')
    expect(shared.aadhaar_no).toBe('••••••••9012')
    expect(shared.bank_ac).toBe('••••••••9012')
    expect(shared.secret).toBeUndefined()
    expect(shared.programme).toBe('Diploma')
  })
})

describe('the PDF itself', () => {
  it('is a PDF well under the size cap, in English', async () => {
    const t0 = Date.now()
    const bytes = await buildConfirmationPdf(buildPdfModel(base()), null)
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-')
    expect(bytes.length).toBeLessThan(PDF_MAX_BYTES)
    expect(Date.now() - t0).toBeLessThan(15_000)
  })

  it('builds in Malayalam, Hindi, Tamil and Arabic, with 50 people, and stays bounded', async () => {
    const people = Array.from({ length: 50 }, (_, i) => ({ ...row, name: `അനു ${i + 1}`, note: 'വിവരങ്ങൾ '.repeat(40) }))
    for (const [lang, rtl] of [['ml', false], ['hi', false], ['ta', false], ['ar', true]] as const) {
      const w = FORM_STRINGS[lang]
      const t0 = Date.now()
      const bytes = await buildConfirmationPdf(
        buildPdfModel(base({ words: w, lang, rtl, rows: people, groupLabel: 'പങ്കാളി', groupKeys: ['name', 'age'], nameKey: 'name', personKeys: ['age'], fields: [...fields, f('long', 'വിവരം', 'textarea')] })),
        null,
      )
      expect(bytes.subarray(0, 5).toString()).toBe('%PDF-')
      expect(bytes.length).toBeLessThan(PDF_MAX_BYTES)
      expect(Date.now() - t0).toBeLessThan(15_000)
    }
  }, 60_000)

  it('a logo that cannot be used costs the logo, not the PDF', async () => {
    const bytes = await buildConfirmationPdf(buildPdfModel(base()), { bytes: Buffer.from('not an image'), mime: 'image/png' })
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-')
  })
})

describe('what the lookup page shows of other people’s details (bug found in review)', () => {
  const rich = [
    f('mobile', 'Mobile', 'phone'),
    f('email', 'Email', 'email'),
    f('home', 'Home address', 'textarea'),
    f('dob', 'Date of birth', 'date'),
    f('city', 'City'),
  ]
  const r = { mobile: '+91 98765 44321', email: 'anu.s@example.com', home: '12 Main Road, Kochi', dob: '2000-05-01', city: 'Kochi' }

  it('masks phones, emails, addresses and birth dates, keeps the rest', () => {
    const { shared } = splitRows(rich, [], [r], 'mask')
    expect(shared.mobile).toMatch(/^•+4321$/)
    expect(shared.email).toBe('a•••@example.com')
    expect(String(shared.home)).not.toMatch(/Main Road/)
    expect(String(shared.dob)).not.toMatch(/2000|05/)
    expect(shared.city).toBe('Kochi')
  })

  it('a PDF reached from the lookup carries the same masks; one from the submit keeps the details', () => {
    const masked = splitRows(rich, [], [r], 'omit-masked').shared
    expect(masked.mobile).toMatch(/^•+4321$/)
    expect(String(masked.home)).not.toMatch(/Main Road/)
    const own = splitRows(rich, [], [r], 'omit').shared
    expect(own.mobile).toBe('+91 98765 44321')
    expect(own.email).toBe('anu.s@example.com')
  })
})

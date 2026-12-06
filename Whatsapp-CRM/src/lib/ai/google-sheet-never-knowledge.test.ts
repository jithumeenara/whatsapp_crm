import { describe, expect, it } from 'vitest'
import { serializeSheet } from './google-sheet'

/**
 * A sheet connected as knowledge was written into the text the customer
 * assistant reads column for column, Aadhaar and passwords included. Data
 * Store tables and the stored-row search already drop identity numbers and
 * secrets by column name; the sheet text must too.
 */
describe('serializeSheet leaves identity and secret columns out', () => {
  const sheet = {
    title: 'Trainees',
    headers: ['Course', 'Fee', 'Aadhaar No', 'PAN', 'Portal Password', 'OTP', 'Seats'],
    rows: [
      ['STP-M', '4500', '1234 5678 9012', 'ABCDE1234F', 'hunter2', '482913', '30'],
      ['MDP', '9000', '2345 6789 0123', 'PQRSX9876K', 'letmein', '110022', '12'],
    ],
    truncated: false,
  }

  it('does not write an Aadhaar, PAN, password or OTP value into the text', () => {
    const text = serializeSheet(sheet)
    expect(text).not.toMatch(/1234 5678 9012|2345 6789 0123/)
    expect(text).not.toMatch(/ABCDE1234F|PQRSX9876K/)
    expect(text).not.toMatch(/hunter2|letmein/)
    expect(text).not.toMatch(/482913|110022/)
    expect(text).not.toMatch(/Aadhaar|PAN:|Password|OTP/)
  })

  it('keeps the ordinary columns, labelled', () => {
    const text = serializeSheet(sheet)
    expect(text).toContain('Course: STP-M | Fee: 4500 | Seats: 30')
    expect(text).toContain('Course: MDP | Fee: 9000 | Seats: 12')
  })

  it('a bank account or IFSC column (published on purpose) is kept', () => {
    const text = serializeSheet({ title: null, headers: ['Bank account', 'IFSC'], rows: [['0012345678', 'SBIN0000123']], truncated: false })
    expect(text).toContain('Bank account: 0012345678 | IFSC: SBIN0000123')
  })
})

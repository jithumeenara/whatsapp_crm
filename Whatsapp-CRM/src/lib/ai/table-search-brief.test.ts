import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable, type SearchOutcome } from './table-search'

/**
 * Owner's request (Hospital, 2026-12-12): "which urology doctor?" got every
 * doctor with designation, qualification and seven day-by-day timings — a
 * wall nobody reads on a phone, and a customer lost. Several long rows: the
 * names first, then ask which one / offer the times. Full rows only when the
 * customer asked for one item's details (details: true). Any business.
 */
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY']
const DOCTORS: LoadedTable = {
  tableId: 'doctors', knowledgeId: 'k-doctors', name: 'Doctors', purpose: null, askFirst: null, upcomingBy: null, truncated: false,
  fields: [
    { key: 'doctor', label: 'Doctor', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'select' },
    { key: 'desig', label: 'Designation', type: 'text' },
    { key: 'qual', label: 'Qualification', type: 'text' },
    ...DAYS.map((d) => ({ key: d.toLowerCase(), label: d, type: 'text' as const })),
  ],
  rows: [
    { id: 'a', data: { doctor: 'Dr. N.P Sasikumar', spec: 'UROLOGY', desig: 'Senior Consultant', qual: 'MBBS, MS, MCh', wednesday: '01:00PM TO 03:00PM', friday: '01:00PM TO 03:00PM' } },
    { id: 'b', data: { doctor: 'Dr. Rahul', spec: 'UROLOGY', desig: 'Consultant', qual: 'MBBS, MS', monday: '09:00AM TO 11:00AM', tuesday: '09:00AM TO 11:00AM' } },
  ],
}

const run = (args: Record<string, unknown>) =>
  searchTable([DOCTORS], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'contains', value: 'Urology' }], ...args }, '2026-12-12')

function records(out: SearchOutcome) {
  if (out.kind !== 'records') throw new Error(`expected records, got ${out.kind}`)
  return out
}

describe('several long rows: names first, then ask', () => {
  it('lists the names without timings or qualifications', () => {
    const out = records(run({}))
    expect(out.list).toContain('Dr. N.P Sasikumar')
    expect(out.list).toContain('Dr. Rahul')
    expect(out.list).not.toMatch(/WEDNESDAY|MONDAY|MBBS/)
    expect(out.how_to_show).toMatch(/which one/i)
  })

  it('details: true gives the full rows (the customer asked for the timings)', () => {
    const out = records(run({ details: true }))
    expect(out.list).toMatch(/WEDNESDAY: 01:00PM TO 03:00PM/)
  })
})

describe('one long row', () => {
  it('is brief, and the timings are offered rather than poured out', () => {
    const out = records(run({ words: 'Sasikumar' }))
    expect(out.list).toContain('Dr. N.P Sasikumar')
    expect(out.list).not.toMatch(/WEDNESDAY|MBBS/)
    expect(out.how_to_show).toMatch(/offer/i)
  })

  it('details: true shows it whole', () => {
    expect(records(run({ words: 'Sasikumar', details: true })).list).toMatch(/FRIDAY: 01:00PM TO 03:00PM/)
  })
})

import { describe, expect, it } from 'vitest'
import { renderRow, searchTable, type LoadedTable } from './table-search'

/**
 * Bug (Hospital, 2026-12-06, WhatsApp screenshot): a doctor schedule came out
 * as one long run-on line — "Dr. X — S. No: 1 · Speciality: … · MONDAY: N/A ·
 * TUESDAY: N/A · …" — unreadable on a phone. And "doctors available on
 * Monday" listed doctors whose Monday was N/A, because a search could not
 * ask for "has a real entry". Works for any table, not just doctors.
 */

const doctors: LoadedTable = {
  name: 'Doctors',
  fields: [
    { key: 'sno', label: 'S. No', type: 'number' },
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'text' },
    { key: 'desig', label: 'Designation', type: 'text' },
    { key: 'mon', label: 'MONDAY', type: 'text' },
    { key: 'tue', label: 'TUESDAY', type: 'text' },
    { key: 'wed', label: 'WEDNESDAY', type: 'text' },
  ],
  rows: [
    { id: 'r1', data: { sno: 1, name: 'Dr. C.S. Vikraman', spec: 'Orthopaedics', desig: 'Chief Consultant', mon: 'N/A', tue: 'N/A', wed: '08:00AM TO 12:30PM' } },
    { id: 'r2', data: { sno: 4, name: 'Dr. Harikumar G', spec: 'Orthopaedics', desig: 'Senior Consultant', mon: '08:30AM TO 12:30PM', tue: 'NA', wed: '08:30AM TO 12:30PM' } },
    { id: 'r3', data: { sno: 7, name: 'Dr. Asha R', spec: 'Orthopaedics', desig: 'Consultant', mon: '-', tue: '04:00 PM TO 05:30 PM', wed: '' } },
  ],
} as unknown as LoadedTable

describe('a long row is readable on a phone', () => {
  it('puts each detail on its own line, and leaves out N/A and the serial number', () => {
    const { line } = renderRow(doctors, doctors.rows[1])
    expect(line).toBe('*Dr. Harikumar G*\nSpeciality: Orthopaedics\nDesignation: Senior Consultant\nMONDAY: 08:30AM TO 12:30PM\nWEDNESDAY: 08:30AM TO 12:30PM')
    expect(line).not.toMatch(/N\/A|\bNA\b|S\. No/)
  })

  // Owner changed this on 2026-12-12 (approved test change): full rows only
  // when the customer asks for details — so the layout is checked there.
  it('a list of long rows has a blank line between people', () => {
    const out = searchTable([doctors], { table: 'Doctors', details: true }, '2026-12-06')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.list).toContain('12:30PM\n\n- *Dr. Harikumar G*')
  })
})

describe('"who is available on Monday"', () => {
  it('has_value keeps only rows with a real entry in that column', () => {
    const out = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'MONDAY', match: 'has_value', value: 'yes' }] }, '2026-12-06')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.records.map((r) => r.line.split('\n')[0])).toEqual(['*Dr. Harikumar G*'])
  })
})

/**
 * Owner's choice (2026-12-06): a list of several long rows shows only the
 * name, one main detail and what was asked for (that day's time), then
 * offers more. One match shows everything.
 */
describe('several long rows: short list, then offer more', () => {
  const more: LoadedTable = {
    ...doctors,
    rows: [
      ...doctors.rows,
      { id: 'r4', data: { sno: 9, name: 'Dr. Abhijith C Anil', spec: 'Orthopaedics', desig: 'Consultant', mon: '04:00 PM TO 05:00 PM', tue: 'N/A', wed: 'N/A' } },
    ],
  } as LoadedTable

  it('shows name, the main detail and the asked day only', () => {
    const out = searchTable([more], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'Orthopaedics' }, { column: 'MONDAY', match: 'has_value', value: 'yes' }] }, '2026-12-06')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.records.map((r) => r.line)).toEqual([
      '*Dr. Harikumar G*\nSenior Consultant\nMONDAY: 08:30AM TO 12:30PM',
      '*Dr. Abhijith C Anil*\nConsultant\nMONDAY: 04:00 PM TO 05:00 PM',
    ])
    expect(out.how_to_show).toMatch(/offer|more about/i)
  })

  // Owner changed this on 2026-12-12 (approved test change): one match is
  // brief too; every detail when the customer asks (details: true).
  it('one match shows every detail', () => {
    const out = searchTable([more], { table: 'Doctors', words: 'Harikumar', details: true }, '2026-12-06')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.records[0].line).toContain('WEDNESDAY: 08:30AM TO 12:30PM')
  })
})

/** Security review (2026-12-06): "Leave", "Off", "Holiday" in a day cell
 *  is not availability; "Fee: None" must still be shown in full view. */
describe('not-available words', () => {
  const t: LoadedTable = {
    ...doctors,
    rows: [
      { id: 'a', data: { name: 'Dr. A', spec: 'ENT', desig: 'Consultant', mon: 'Leave', tue: 'None', wed: '' } },
      { id: 'b', data: { name: 'Dr. B', spec: 'ENT', desig: 'Consultant', mon: 'Off', tue: '', wed: '' } },
      { id: 'c', data: { name: 'Dr. C', spec: 'ENT', desig: 'Consultant', mon: 'Holiday', tue: '', wed: '' } },
      { id: 'd', data: { name: 'Dr. D', spec: 'ENT', desig: 'Consultant', mon: '10 AM TO 1 PM', tue: '', wed: '' } },
    ],
  } as LoadedTable

  it('has_value skips leave / off / holiday', () => {
    const out = searchTable([t], { table: 'Doctors', filters: [{ column: 'MONDAY', match: 'has_value', value: 'yes' }] }, '2026-12-06')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.records.map((r) => r.line.split(/\n| — /)[0])).toEqual(['*Dr. D*'])
  })

  it('a real word like "None" is still shown in full view', () => {
    expect(renderRow(t, t.rows[0]).line).toContain('TUESDAY: None')
  })
})

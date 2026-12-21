import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable } from './table-search'
import { CUSTOMER_TOOL_DECLARATIONS } from './customer-tools'

/**
 * Rebuild plan phase 0 (Hospital, 2026-12-20): the customer received
 * `default_api:search_records{filters:[…]}` as text. A list of objects in a
 * tool's parameters is the shape that makes Gemini write the call out as
 * text instead of calling it (Gemini 3.x repro). The table search takes up
 * to three flat conditions instead; the old list is still read, so saved
 * evals and the sheet search keep working.
 */

const TABLE: LoadedTable = {
  tableId: 't', knowledgeId: 'k', name: 'Doctors', purpose: null, askFirst: null, upcomingBy: null, truncated: false,
  fields: [
    { key: 'doctor', label: 'Doctor', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'select' },
    { key: 'monday', label: 'MONDAY', type: 'text' },
  ],
  rows: [
    { id: 'a', data: { doctor: 'Dr. Shibu John', spec: 'ORTHOPAEDICS', monday: '08:00AM TO 12:30PM' } },
    { id: 'b', data: { doctor: 'Dr. Arun Viswanath', spec: 'ORTHOPAEDICS' } },
    { id: 'c', data: { doctor: 'Dr. Meera Nair', spec: 'GENERAL MEDICINE', monday: '09:00AM TO 01:00PM' } },
  ],
}
const names = (out: ReturnType<typeof searchTable>) => (out.kind === 'records' ? out.list : out.kind)

describe('search_records takes flat conditions', () => {
  it('its parameters hold no list of objects', () => {
    const decl = CUSTOMER_TOOL_DECLARATIONS.find((d) => d.name === 'search_records')
    const props = (decl?.parameters as { properties: Record<string, { type: string; items?: { type: string } }> }).properties
    for (const [name, p] of Object.entries(props)) {
      expect(p.type, name).not.toBe('object')
      if (p.type === 'array') expect(p.items?.type, name).not.toBe('object')
    }
    expect(props.filter1_column && props.filter1_match && props.filter1_value).toBeTruthy()
  })

  it('one flat condition finds what the list did', () => {
    const flat = searchTable([TABLE], { table: 'Doctors', filter1_column: 'Speciality', filter1_match: 'contains', filter1_value: 'Ortho' }, '2026-12-21')
    const list = searchTable([TABLE], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'contains', value: 'Ortho' }] }, '2026-12-21')
    expect(names(flat)).toEqual(names(list))
    expect(names(flat)).toMatch(/Shibu/)
    expect(names(flat)).not.toMatch(/Meera/)
  })

  it('two flat conditions both apply', () => {
    const out = searchTable([TABLE], {
      table: 'Doctors',
      filter1_column: 'Speciality', filter1_match: 'contains', filter1_value: 'Ortho',
      filter2_column: 'MONDAY', filter2_match: 'has_value', filter2_value: 'yes',
    }, '2026-12-21')
    expect(names(out)).toMatch(/Shibu/)
    expect(names(out)).not.toMatch(/Arun|Meera/)
  })

  it('a condition with no column or value is ignored, the match defaults to is', () => {
    const out = searchTable([TABLE], { table: 'Doctors', filter1_column: 'Speciality', filter1_value: 'GENERAL MEDICINE', filter2_column: 'Doctor' }, '2026-12-21')
    expect(names(out)).toMatch(/Meera/)
    expect(names(out)).not.toMatch(/Shibu/)
  })
})

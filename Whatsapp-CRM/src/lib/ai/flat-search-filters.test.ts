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

  it('the match defaults to is; an empty condition is skipped, a half-filled one is an error', () => {
    const out = searchTable([TABLE], { table: 'Doctors', filter1_column: 'Speciality', filter1_value: 'GENERAL MEDICINE', filter2_column: '', filter2_value: '' }, '2026-12-21')
    expect(names(out)).toMatch(/Meera/)
    expect(names(out)).not.toMatch(/Shibu/)
    expect(searchTable([TABLE], { table: 'Doctors', filter1_column: 'Speciality', filter1_value: 'GENERAL MEDICINE', filter2_column: 'Doctor' }, '2026-12-21').kind).toBe('error')
  })
})

// Local attack tests (pre-push, 2026-12-22): a customer can steer the
// model's tool arguments, so hostile flat arguments must fail safely.
describe('hostile flat arguments fail safely', () => {
  const run = (args: Record<string, unknown>) => searchTable([TABLE], { table: 'Doctors', ...args }, '2026-12-21')
  it('a table the account has not made searchable is refused', () => {
    expect(searchTable([TABLE], { table: 'Patients', filter1_column: 'Phone', filter1_value: '9' }, '2026-12-21').kind).toBe('error')
  })
  it('an unknown column is an error, never all rows', () => {
    expect(run({ filter1_column: 'password_hash', filter1_value: 'x' }).kind).toBe('error')
  })
  it('an unknown match falls back to "is"', () => {
    const out = run({ filter1_column: 'Speciality', filter1_match: "contains'; DROP TABLE x;--", filter1_value: 'ORTHOPAEDICS' })
    expect(names(out)).toMatch(/Shibu/)
    expect(names(out)).not.toMatch(/Meera/)
  })
  it('objects, numbers and huge values do not crash', () => {
    expect(() => run({ filter1_column: { toString: 1 }, filter1_match: 5, filter1_value: ['a'] })).not.toThrow()
    expect(() => run({ filter1_column: 'Doctor', filter1_match: 'contains', filter1_value: 'a'.repeat(100_000) })).not.toThrow()
  })
  it('no more than 8 conditions, whichever shape they come in', () => {
    const list = Array.from({ length: 10 }, () => ({ column: 'nope', match: 'is', value: 'x' }))
    // The 8 listed ones are read first and fail on the unknown column; the flat ones past the cap are never read.
    expect(run({ filters: list, filter1_column: 'Speciality', filter1_value: 'ORTHOPAEDICS' }).kind).toBe('error')
  })
})

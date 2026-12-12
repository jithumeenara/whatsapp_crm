import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable, type SearchOutcome } from './table-search'

/**
 * Bug (Hospital, 2026-12-12): a customer asked for the urology doctor and
 * the reply listed Dr. Aruna Murty — NEUROLOGY — first. "neurology"
 * contains the letters "urology" (ne-urology), and the text match looked
 * inside words. A value must match from the start of a word.
 */
const DOCTORS: LoadedTable = {
  tableId: 'doctors', knowledgeId: 'k-doctors', name: 'Doctors', purpose: null, askFirst: null, upcomingBy: null, truncated: false,
  fields: [
    { key: 'doctor', label: 'Doctor', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'select' },
  ],
  rows: [
    { id: 'n', data: { doctor: 'Dr. Aruna Murty', spec: 'NEUROLOGY' } },
    { id: 'u', data: { doctor: 'Dr. N.P Sasikumar', spec: 'UROLOGY' } },
    { id: 'c', data: { doctor: 'Dr. Anil', spec: 'Cardiology' } },
    { id: 'nu', data: { doctor: 'Dr. Leela', spec: 'Neuro surgery' } },
  ],
}

const NAMES: Record<string, string> = { 'Aruna Murty': 'n', Sasikumar: 'u', Anil: 'c', Leela: 'nu' }
function ids(out: SearchOutcome): string[] {
  if (out.kind !== 'records') return []
  return out.records.map((r) => Object.entries(NAMES).find(([name]) => r.raw.includes(name))?.[1] ?? '?')
}
const run = (filters: unknown, words?: string) => searchTable([DOCTORS], { table: 'Doctors', filters, words }, '2026-12-12')

describe('a text value matches whole words, not letters inside a word', () => {
  it('"urology" finds the urologist only, never the neurologist', () => {
    expect(ids(run([{ column: 'Speciality', match: 'contains', value: 'Urology' }]))).toEqual(['u'])
  })

  it('free words do the same', () => {
    expect(ids(run([], 'urology'))).toEqual(['u'])
  })

  it('the start of a word still matches: "cardio" finds Cardiology, "neuro" finds both neuro rows', () => {
    expect(ids(run([{ column: 'Speciality', match: 'contains', value: 'cardio' }]))).toEqual(['c'])
    expect(ids(run([{ column: 'Speciality', match: 'contains', value: 'neuro' }])).sort()).toEqual(['n', 'nu'])
  })
})

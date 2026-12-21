import { describe, it, expect } from 'vitest'

/**
 * Owner, 2026-12-21: when a customer asks about a month's programmes, the
 * assistant must work from today's date — never offer anything that has
 * already happened, and say plainly that it ended (and when) — for every
 * business, not only the training centre.
 *
 * The search used to hand ended rows to the model like any other, leaving
 * "is this over?" to the model's own reading of the dates. Now code marks
 * each ended row, so the customer's list says "Ended", and the result
 * tells the model not to offer it. Only schedule columns decide (the
 * shared rule in schedule-dates.ts): a doctor's "Joined on" never makes a
 * doctor look ended.
 */

import { searchTable, type LoadedTable } from './table-search'

const TODAY = '2026-12-21'

function table(partial: Partial<LoadedTable> & Pick<LoadedTable, 'name' | 'fields' | 'rows'>): LoadedTable {
  return { tableId: partial.name, knowledgeId: `k-${partial.name}`, purpose: null, askFirst: null, upcomingBy: null, truncated: false, ...partial }
}

const TRAINING = table({
  name: 'Training',
  fields: [
    { key: 'name', label: 'Name of programme', type: 'select' },
    { key: 'month', label: 'Month', type: 'select' },
    { key: 'from', label: 'Date from', type: 'date' },
    { key: 'to', label: 'Date To', type: 'date' },
  ],
  rows: [
    { id: 'dec', data: { name: 'STP (M)', month: 'december', from: '2026-12-14', to: '2026-12-18' } },
    { id: 'now', data: { name: 'Gold loan', month: 'december', from: '2026-12-20', to: '2026-12-22' } },
    { id: 'jan', data: { name: 'STP (S)', month: 'january', from: '2027-01-11', to: '2027-01-15' } },
  ],
})

const DOCTORS = table({
  name: 'Doctors',
  fields: [
    { key: 'name', label: 'Doctor', type: 'text' },
    { key: 'dept', label: 'Department', type: 'select' },
    { key: 'joined', label: 'Joined on', type: 'date' },
  ],
  rows: [{ id: 'a', data: { name: 'Dr. Anu', dept: 'General medicine', joined: '2015-06-01' } }],
})

type Records = Extract<ReturnType<typeof searchTable>, { kind: 'records' }>
const asRecords = (o: ReturnType<typeof searchTable>) => o as Records

describe('ended rows are marked in code, for any business', () => {
  it('a December batch that ran 14–18 Dec is shown as Ended on the 21st', () => {
    const r = asRecords(searchTable([TRAINING], { table: 'Training', filters: [{ column: 'Month', match: 'is', value: 'December' }] }, TODAY))
    const dec = r.records.find((x) => x.line.includes('STP (M)'))!
    expect(dec.line).toMatch(/Ended/)
    expect(r.note ?? '').toMatch(/ended/i)
  })

  it('one still running, and one to come, are not marked', () => {
    const r = asRecords(searchTable([TRAINING], { table: 'Training' }, TODAY))
    expect(r.records.find((x) => x.line.includes('Gold loan'))!.line).not.toMatch(/Ended/)
    expect(r.records.find((x) => x.line.includes('STP (S)'))!.line).not.toMatch(/Ended/)
  })

  it('a doctor is never marked Ended because of a joining date', () => {
    const r = asRecords(searchTable([DOCTORS], { table: 'Doctors' }, TODAY))
    expect(r.records[0].line).not.toMatch(/Ended/)
    expect(r.note ?? '').not.toMatch(/ended/i)
  })
})

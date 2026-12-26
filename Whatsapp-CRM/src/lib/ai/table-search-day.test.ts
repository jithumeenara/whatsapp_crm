import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable } from './table-search'

// Bug (SP Fort live chat, 2026-12-23): the booking was settled for a
// Wednesday, yet "timings?" sent all six days again; and the reply said
// "available today" without knowing what day today was. A timetable with a
// column per day shows only the day the chat is about, and the search says
// what day today is. Any business with day columns: clinics, classes, shops.

const doctors: LoadedTable = {
  tableId: 't1', knowledgeId: 'k1', name: 'Doctors', purpose: null,
  fields: [
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'text' },
    { key: 'mon', label: 'MONDAY', type: 'text' },
    { key: 'tue', label: 'TUESDAY', type: 'text' },
    { key: 'wed', label: 'WEDNESDAY', type: 'text' },
    { key: 'thu', label: 'THURSDAY', type: 'text' },
  ],
  rows: [
    { id: '1', data: { name: 'Dr. ARUNA MURTY', spec: 'NEUROLOGY', mon: '01:30PM TO 02:30PM', tue: '01:30PM TO 02:30PM', wed: '02:00PM TO 03:00PM', thu: '01:30PM TO 02:30PM' } },
  ],
  askFirst: null, upcomingBy: null, truncated: false,
}
// 2026-12-23 is a Wednesday; 2026-12-24 a Thursday.
const wed = '2026-12-23'
const line = (o: ReturnType<typeof searchTable>) => (o.kind === 'records' ? o.list : '')
const note = (o: ReturnType<typeof searchTable>) => (o.kind === 'records' ? o.note ?? '' : '')

describe('the day the chat is about', () => {
  it('a day named in the message: only that day is shown', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: [], message: 'timing on wednesday?' })
    expect(line(o)).toContain('WEDNESDAY: 02:00PM TO 03:00PM')
    expect(line(o)).not.toMatch(/MONDAY|TUESDAY|THURSDAY/)
  })

  it('a day the chat settled earlier (noted in memory) counts too', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: ['Neurology', 'Wednesday'], message: 'timings?' })
    expect(line(o)).not.toMatch(/MONDAY|TUESDAY|THURSDAY/)
  })

  it('the newest message wins over the noted day', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: ['Wednesday'], message: 'what about Monday?' })
    expect(line(o)).toContain('MONDAY')
    expect(line(o)).not.toMatch(/WEDNESDAY|TUESDAY/)
  })

  it('"today" and "tomorrow", in Malayalam too, are the business\'s days', () => {
    expect(line(searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: [], message: 'innu undo?' }))).not.toMatch(/MONDAY|TUESDAY|THURSDAY/)
    const t = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: [], message: 'നാളെ ഉണ്ടോ?' })
    expect(line(t)).toContain('THURSDAY')
    expect(line(t)).not.toMatch(/WEDNESDAY/)
  })

  it('asking for other days, or several days, shows them all', () => {
    for (const message of ['Wednesday not possible, any other day?', 'Monday or Tuesday?', 'which days is she there?']) {
      const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: ['Wednesday'], message })
      expect(line(o), message).toMatch(/MONDAY[\s\S]*TUESDAY/)
    }
  })

  it('without the chat (no focus) nothing changes', () => {
    expect(line(searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed))).toMatch(/MONDAY[\s\S]*THURSDAY/)
  })
})

describe('what day today is', () => {
  it('a table with day columns says it', () => {
    expect(note(searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, wed))).toMatch(/today is Wednesday/i)
    expect(note(searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, '2026-12-24'))).toMatch(/today is Thursday/i)
  })

  it('other tables do not', () => {
    const courses = { ...doctors, name: 'Courses', fields: doctors.fields.slice(0, 2) }
    expect(note(searchTable([courses], { table: 'Courses', words: 'Aruna' }, wed))).not.toMatch(/today is/i)
  })
})

describe('wiring', () => {
  it('the customer\'s message reaches the search even without memory', () => {
    const src = readFileSync(join(__dirname, 'customer-pipeline.ts'), 'utf8')
    expect(src).toMatch(/if \(toolContext && !toolContext\.focus\) toolContext\.focus = \{ subjects: \[\], message: args\.customerMessage \}/)
  })
})

// Security review of ecb45b1f (2026-12-26).
describe('review fixes', () => {
  const allDays = /MONDAY[\s\S]*TUESDAY[\s\S]*WEDNESDAY[\s\S]*THURSDAY/
  it('an open question keeps every day even with a noted day', () => {
    for (const message of ['which day is she available?', 'when else?', 'day after tomorrow?', 'any time this week?']) {
      const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: ['Wednesday'], message })
      expect(line(o), message).toMatch(allDays)
    }
  })

  it('a search on a day column is not hidden by another day', () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'MONDAY', match: 'has_value', value: 'yes' }], details: true }, wed, { subjects: ['Wednesday'], message: 'timings?' })
    expect(line(o)).toContain('MONDAY')
  })

  it('a name like Shani or a word like velli is not a day', () => {
    const week: LoadedTable = {
      ...doctors,
      fields: [...doctors.fields, { key: 'fri', label: 'FRIDAY', type: 'text' }, { key: 'sat', label: 'SATURDAY', type: 'text' }],
      rows: doctors.rows.map((r) => ({ ...r, data: { ...r.data, fri: '10AM', sat: '11AM' } })),
    }
    for (const message of ['Dr. Shani timings?', 'sani doctor undo?', 'velli coin price?', 'Dr. Budhan?']) {
      const o = searchTable([week], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: [], message })
      expect(line(o), message).toMatch(allDays)
    }
  })

  it('"Tues" and "Thurs" columns count as days', () => {
    const short = { ...doctors, fields: doctors.fields.map((f) => (f.key === 'tue' ? { ...f, label: 'Tues' } : f.key === 'thu' ? { ...f, label: 'Thurs' } : f)) }
    const o = searchTable([short], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: [], message: 'monday timing?' })
    expect(line(o)).not.toMatch(/Tues|Thurs|WEDNESDAY/)
  })
})

describe('second review (2026-12-26)', () => {
  const week: LoadedTable = {
    ...doctors,
    fields: [...doctors.fields, { key: 'fri', label: 'FRIDAY', type: 'text' }, { key: 'sat', label: 'SATURDAY', type: 'text' }],
    rows: doctors.rows.map((r) => ({ ...r, data: { ...r.data, fri: '10AM', sat: '11AM' } })),
  }
  it('a day word that may be a name keeps every day, not the noted one', () => {
    for (const message of ['shani aazhcha undo?', 'velli undo?', 'ശനി ആഴ്ച ഉണ്ടോ?', 'mattannal undo?']) {
      const o = searchTable([week], { table: 'Doctors', words: 'Aruna', details: true }, wed, { subjects: ['Wednesday'], message })
      expect(line(o), message).toMatch(/SATURDAY/)
      expect(line(o), message).toMatch(/FRIDAY/)
    }
  })
})

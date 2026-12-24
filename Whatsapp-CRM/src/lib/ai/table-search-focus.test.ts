import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable } from './table-search'

// Bug (SP Fort live chat, 2026-12-23): the chat had settled on Neurology and
// Dr. Aruna Murty. "Timings?" listed an ENT doctor also called Aruna, and
// "Afternoon" listed orthopaedic and paediatric doctors as "our Neurology
// specialist". A search keeps to what the chat is about unless the customer
// names something else.

const doctors: LoadedTable = {
  tableId: 't1', knowledgeId: 'k1', name: 'Doctors', purpose: null,
  fields: [
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'text' },
    { key: 'op', label: 'OP time', type: 'text' },
  ],
  rows: [
    { id: '1', data: { name: 'Dr. ARUNA DAS', spec: 'ENT', op: 'Mon-Fri 10:30AM to 01:00PM' } },
    { id: '2', data: { name: 'Dr. ARUNA MURTY', spec: 'NEUROLOGY', op: 'Mon-Sat 01:30PM to 02:30PM' } },
    { id: '3', data: { name: 'Dr. PRAVEEN S JOSE', spec: 'Orthopaedics', op: 'Mon-Fri 02:00PM to 04:00PM' } },
    { id: '4', data: { name: 'Dr. NEETHU S', spec: 'PAEDIATRICS', op: 'Mon-Fri 02:00PM to 05:00PM' } },
    { id: '5', data: { name: 'Dr. RAHUL K', spec: 'Cardiology', op: 'Mon-Fri 09:00AM to 12:00PM' } },
  ],
  askFirst: null, upcomingBy: null, truncated: false,
}
const today = '2026-12-23'
const names = (o: ReturnType<typeof searchTable>) => (o.kind === 'records' ? o.records.map((r) => r.line.split('\n')[0]) : [])
const chat = { subjects: ['Neurology', 'Dr. Aruna Murty', 'Zamin', '9', 'Wednesday'] }

describe('wiring', () => {
  const read = (f: string) => readFileSync(join(__dirname, f), 'utf8').replace(/\r\n/g, '\n')
  it('the chat\'s noted details reach the search tool', () => {
    expect(read('customer-pipeline.ts')).toMatch(/toolContext\.focus = \{ subjects: args\.memory\.facts\.map\(\(f\) => f\.value\), message: args\.customerMessage \}/)
    expect(read('customer-tools.ts')).toMatch(/runTableSearch\(args, ctx\.accountId, ctx\.focus\)/)
    expect(read('table-search-store.ts')).toMatch(/searchTable\(tables, args, await businessToday\(accountId\), focus\)/)
  })
})

describe('a search keeps to what the chat is about', () => {
  it('"timings?" for Aruna does not bring the ENT doctor', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, today, { ...chat, message: 'I would like to know about the consultation timings' })
    expect(names(o).join(' ')).toContain('MURTY')
    expect(names(o).join(' ')).not.toContain('DAS')
  })

  it('"Afternoon" does not offer other departments as the specialist', () => {
    // Without the chat's subject this search finds four other doctors.
    expect(names(searchTable([doctors], { table: 'Doctors', words: 'Mon-Fri' }, today))).toHaveLength(4)
    const o = searchTable([doctors], { table: 'Doctors', words: 'Mon-Fri' }, today, { ...chat, message: 'Afternoon' })
    expect(o.kind).toBe('records')
    expect(names(o).join(' ')).not.toMatch(/PRAVEEN|NEETHU/)
    expect(o.kind === 'records' && o.note).toMatch(/none of the rows found are for/i)
  })

  it('says what it kept to, so the reply can explain', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, today, { ...chat, message: 'timings?' })
    expect(o.kind === 'records' && o.note).toMatch(/Neurology|Aruna Murty/i)
  })

  it('a customer naming something else gets that, not the old subject', () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'ENT' }] }, today, { ...chat, message: 'Do you have an ENT doctor?' })
    expect(names(o).join(' ')).toContain('DAS')
  })

  it('without a subject nothing changes', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, today, { subjects: [], message: 'timings?' })
    expect(names(o)).toHaveLength(2)
  })

  it('a detail that names no row (their name, an age, a weekday in every row) is ignored', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, today, { subjects: ['Zamin', '9', 'Mon'], message: 'timings?' })
    expect(names(o)).toHaveLength(2)
  })
})

// Security review of 1a0ebe52 (2026-12-24): the memory is a turn behind, so
// a search for another department must not be emptied by the old subject;
// a long message must not stall the server; the newest notes count.
describe('review fixes', () => {
  it('a search for another department finds it while the chat was on Neurology', () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'Cardiology' }] }, today, { ...chat, message: 'Do you have a cardiologist?' })
    expect(names(o).join(' ')).toContain('RAHUL')
  })

  it('the heart doctor asked in other words still comes through the search term', () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'Cardiology' }] }, today, { ...chat, message: 'heart doctor available?' })
    expect(names(o).join(' ')).toContain('RAHUL')
  })

  it("the customer's own name matching a doctor does not hide the department searched", () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'ENT' }] }, today, { subjects: ['Neethu', 'Kochi'], message: 'is there one for ear pain?' })
    expect(names(o).join(' ')).toContain('DAS')
  })

  it('the newest noted details count when there are many', () => {
    const old = Array.from({ length: 12 }, (_, i) => `Old note ${i + 1}`)
    const o = searchTable([doctors], { table: 'Doctors', words: 'Aruna' }, today, { subjects: [...old, 'Neurology'], message: 'timings?' })
    expect(names(o).join(' ')).not.toContain('DAS')
  })

  it('no other choices are offered next to "do not offer the others"', () => {
    const o = searchTable([doctors], { table: 'Doctors', filters: [{ column: 'OP time', match: 'contains', value: 'Mon-Fri' }] }, today, { ...chat, message: 'Afternoon' })
    expect(o.kind === 'records' && o.note).toMatch(/none of the rows found are for/i)
    expect(o.kind === 'records' && o.available).toBeFalsy()
  })

  it('a change to a department that is most of the table is not emptied', () => {
    const many: LoadedTable = {
      ...doctors,
      rows: [
        ...doctors.rows,
        ...Array.from({ length: 5 }, (_, i) => ({ id: 'e' + i, data: { name: 'Dr. OTO ' + i, spec: 'ENT', op: 'Mon-Sat 09:00AM to 11:00AM' } })),
      ],
    }
    const o = searchTable([many], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'is', value: 'ENT' }] }, today, { ...chat, message: 'is there one for ear pain?' })
    expect(names(o).join(' ')).toContain('DAS')
  })

  it('a timing search with few rows still keeps to the chat\'s department', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: '02:00PM' }, today, { ...chat, message: 'Afternoon' })
    expect(names(o).join(' ')).not.toMatch(/PRAVEEN|NEETHU/)
  })

  it('a doctor named a turn ago comes through though the subject was the department', () => {
    const o = searchTable([doctors], { table: 'Doctors', words: 'Praveen' }, today, { subjects: ['Neurology'], message: 'timings?' })
    expect(names(o).join(' ')).toContain('PRAVEEN')
  })

  it('a long message on a large table is quick', () => {
    const big: LoadedTable = {
      ...doctors,
      rows: Array.from({ length: 2000 }, (_, i) => ({
        id: String(i),
        data: { name: `Dr. Person ${i}`, spec: ['ENT', 'Neurology', 'Cardiology', 'Orthopaedics'][i % 4], op: 'Mon-Fri 10:00AM to 01:00PM' },
      })),
    }
    const message = Array.from({ length: 1000 }, (_, i) => `w${i.toString(36)}x`).join(' ')
    const subjects = ['Neurology', ...Array.from({ length: 11 }, (_, i) => `Note ${i}`)]
    const t0 = Date.now()
    searchTable([big], { table: 'Doctors', words: 'Mon-Fri' }, today, { subjects, message })
    expect(Date.now() - t0).toBeLessThan(1500)
  }, 60_000)
})

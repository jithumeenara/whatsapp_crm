import { describe, expect, it } from 'vitest'
import { searchTable, type LoadedTable } from './table-search'
import { buildCustomerSystemPrompt, type CustomerAiConfig } from './customer-pipeline'

/**
 * Bug that came back (Hospital, 2026-12-13): "orthopaedics doctors?" got all
 * ten doctors with designation, qualification and every day's timings — a
 * wall of text on a phone. The brief list (efa3777) covered Data Store tables
 * only; a list in a Knowledge Base document was still poured out whole.
 *
 * Owner's rule: give the names only, then ask whether they want the timings,
 * and whether they want to know more about any one of them (for a doctor,
 * speciality and qualification). Any business — courses, products, staff.
 */
const TABLE: LoadedTable = {
  tableId: 't', knowledgeId: 'k', name: 'Doctors', purpose: null, askFirst: null, upcomingBy: null, truncated: false,
  fields: [
    { key: 'doctor', label: 'Doctor', type: 'text' },
    { key: 'spec', label: 'Speciality', type: 'select' },
    { key: 'desig', label: 'Designation', type: 'text' },
    { key: 'qual', label: 'Qualification', type: 'text' },
    { key: 'tuesday', label: 'TUESDAY', type: 'text' },
    { key: 'monday', label: 'MONDAY', type: 'text' },
    { key: 'friday', label: 'FRIDAY', type: 'text' },
  ],
  rows: [
    { id: 'a', data: { doctor: 'Dr. Shibu John', spec: 'ORTHOPAEDICS', desig: 'Senior Consultant', qual: 'MBBS, MS(Ortho)', monday: '08:00AM TO 12:30PM', tuesday: '03:30PM TO 05:30PM' } },
    { id: 'b', data: { doctor: 'Dr. Arun Viswanath', spec: 'ORTHOPAEDICS', desig: 'Senior Consultant', qual: 'MBBS, MS (Ortho)', tuesday: '08:00AM TO 12:30PM', friday: '9.00 AM TO 12.30 PM' } },
  ],
}

describe('a long list is brief and offers two follow-ups', () => {
  it('table look-up: offers the timings AND more about any one of them', () => {
    const out = searchTable([TABLE], { table: 'Doctors', filters: [{ column: 'Speciality', match: 'contains', value: 'Ortho' }] }, '2026-12-13')
    if (out.kind !== 'records') throw new Error(out.kind)
    expect(out.list).not.toMatch(/MBBS|MONDAY/)
    expect(out.how_to_show).toMatch(/timings/i)
    expect(out.how_to_show).toMatch(/more about/i)
  })

  it('knowledge document: the same rule is in the prompt', async () => {
    const { systemPrompt } = await buildCustomerSystemPrompt({
      aiConfig: { ai_auto_reply_enabled: true, active_provider: 'gemini', system_prompt: '', reply_language: null } as unknown as CustomerAiConfig,
      accountId: 'acc-1',
      contactId: 'contact-1',
      customerMessage: 'orthopaedics doctors?',
      selected: {
        qaPairs: [],
        documentChunks: [{ text: '- Dr. SHIBU JOHN\nSpecilaity: Orthopaedics\nQualification: MBBS, MS(Ortho)\nTUESDAY: 03:30PM TO 05:30PM', title: 'Doctors', sourceId: 's1' }],
        confidence: 0.9,
      } as never,
      toolsAvailable: false,
    })
    expect(systemPrompt).toMatch(/LONG LISTS/)
    expect(systemPrompt).toMatch(/only the names/i)
    expect(systemPrompt).toMatch(/timings/i)
    expect(systemPrompt).toMatch(/more about any one/i)
  })
})

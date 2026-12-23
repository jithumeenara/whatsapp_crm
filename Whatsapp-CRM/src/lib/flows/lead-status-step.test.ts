import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { flowLeadStatus } from '@/lib/leads/statuses'

/**
 * BUGS.md "lead status accepts any text", chatbot side: the "Create lead"
 * step wrote its saved lead_status as stored. The form offers only lead
 * statuses, but a flow saved earlier (the old type comment listed
 * contacted / qualified / converted / lost), imported or made through the
 * API can hold another word. That lead was hidden from every status filter,
 * and with migration 244 the database refuses it, so the lead was not made
 * at all. An unknown word is now ignored: a new lead starts as 'new', an
 * existing lead keeps its status.
 */
describe('chatbot "Create lead" step status', () => {
  it('keeps a lead status and ignores anything else', () => {
    expect(flowLeadStatus('follow_up')).toBe('follow_up')
    for (const s of ['contacted', 'qualified', 'Converted', '', ' new', undefined, null, 5]) {
      expect(flowLeadStatus(s)).toBeNull()
    }
  })

  it('the engine never writes the saved lead_status as it is', () => {
    const src = readFileSync(join(process.cwd(), 'src/lib/flows/engine.ts'), 'utf8')
    expect(src).not.toMatch(/status:\s*cfg\.lead_status/)
    expect(src).toMatch(/flowLeadStatus\(cfg\.lead_status\)/)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LEAD_STATUSES } from './statuses'

/**
 * BUGS.md "lead status accepts any text": the routes check the status
 * (isLeadStatus), and migration 244 makes the database refuse any other
 * value too. Its list must be exactly LEAD_STATUSES, or a status added in
 * code would be refused by the database (or a removed one still allowed).
 */
const sql = readFileSync(join(process.cwd(), 'supabase/migrations/244_lead_status_check.sql'), 'utf8')

describe('leads.status database check', () => {
  it('allows exactly the statuses the code allows', () => {
    const m = /CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i.exec(sql)
    expect(m).not.toBeNull()
    const listed = [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort()
    expect(listed).toEqual([...LEAD_STATUSES].sort())
  })

  it('is safe on a server that already holds a bad value, and safe to run twice', () => {
    // A NOT VALID check would make an old bad row uneditable (every update re-checks it),
    // so the check is added only when no row is bad; otherwise a notice, nothing else.
    expect(sql).not.toMatch(/NOT VALID/)
    expect(sql).toMatch(/IF NOT EXISTS/i)
    expect(sql).toMatch(/RAISE NOTICE/)
    expect(sql).toMatch(/status NOT IN/i)
    expect(sql).not.toMatch(/\b(DROP|TRUNCATE|DELETE)\b/i)
    expect(sql).not.toMatch(/\bUPDATE\s+leads\b/i)
  })
})

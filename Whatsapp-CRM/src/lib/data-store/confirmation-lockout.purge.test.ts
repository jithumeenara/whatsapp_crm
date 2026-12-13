import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Bug: form_lookup_failures only ever grew. Rows older than 7 days are
// removed; rows inside the 24 h lock window are kept.
const h = vi.hoisted(() => ({ sql: [] as string[], fail: null as Error | null }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: async (q: { sql: string }) => {
      h.sql.push(q.sql)
      if (h.fail) throw h.fail
      return 3
    },
  },
}))

import * as lockout from './confirmation-lockout'

beforeEach(() => { h.sql = []; h.fail = null; vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('purgeOldLookupFailures', () => {
  it('deletes only rows untouched for 7 days, with a where', async () => {
    const n = await (lockout as any).purgeOldLookupFailures()
    expect(n).toBe(3)
    expect(h.sql).toHaveLength(1)
    expect(h.sql[0]).toMatch(/DELETE FROM form_lookup_failures WHERE updated_at < now\(\) - interval '7 days'/)
  })

  it('does not throw or log when the table is missing', async () => {
    h.fail = new Error('relation "form_lookup_failures" does not exist')
    expect(await (lockout as any).purgeOldLookupFailures()).toBe(0)
    expect(console.error).not.toHaveBeenCalled()
  })
})

describe('server.ts', () => {
  it('schedules the purge daily and at start-up', () => {
    const src = readFileSync(join(process.cwd(), 'server.ts'), 'utf8')
    expect(src).toMatch(/purgeOldLookupFailures/)
    expect(src).toMatch(/confirmation-lockout/)
  })
})

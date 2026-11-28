import { describe, expect, it, vi } from 'vitest'

// Live bug (ACSTI, Settings → Errors, 24 Nov 2026): every private reply
// failed with "function make_interval(days => bigint) does not exist".
// Prisma sends a JS number as bigint; make_interval takes int, so the
// value must be cast (as reports/summary.ts and campaign-data.ts do).

const h = vi.hoisted(() => ({ sql: '' }))
vi.mock('@/lib/db', () => ({
  prisma: { $executeRaw: async (s: TemplateStringsArray) => { h.sql = s.join('?'); return 1 } },
}))

import { claimPrivateReply } from './social-comments'

describe('claimPrivateReply', () => {
  it('casts the 7-day window to int for make_interval', async () => {
    await claimPrivateReply('acc-1', '33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111')
    expect(h.sql).toContain('make_interval(days => ?::int)')
  })
})

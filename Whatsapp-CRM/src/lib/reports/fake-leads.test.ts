import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7b in Reports: may-be-fake counts by source and ad, scoped like the rest of the lead report.
const h = vi.hoisted(() => ({
  seen: [] as Array<{ text: string; values: unknown[] }>,
  answers: [] as unknown[][],
  fail: false,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      h.seen.push({ text: q.sql, values: q.values })
      if (h.fail) throw new Error('relation "lead_fake_flags" does not exist')
      return h.answers.shift() ?? []
    },
  },
}))

import { fakeLeadStats } from './fake-leads'

const ACC = '11111111-1111-1111-1111-111111111111'
const AGENT = '22222222-2222-2222-2222-222222222222'
const FROM = new Date('2026-12-01T00:00:00Z')
const TO = new Date('2026-12-08T00:00:00Z')

beforeEach(() => { h.seen = []; h.answers = []; h.fail = false })

describe('fakeLeadStats', () => {
  it('counts the account\'s period cohort; only standing flags count', async () => {
    h.answers = [
      [{ label: null, total: 40, fake: 6 }],
      [{ label: 'meta_ads', total: 30, fake: 5 }, { label: null, total: 10, fake: 1 }],
      [{ label: 'Summer offer', total: 12, fake: 4 }],
    ]
    const r = await fakeLeadStats({ accountId: ACC, userId: null, from: FROM, to: TO })
    expect(r).toEqual({
      total: 40, fake: 6,
      bySource: [{ label: 'meta_ads', total: 30, fake: 5 }, { label: 'Unknown', total: 10, fake: 1 }],
      byAd: [{ label: 'Summer offer', total: 12, fake: 4 }],
    })
    expect(h.seen).toHaveLength(3)
    for (const q of h.seen) {
      expect(q.text).toContain('l.account_id = ?::uuid')
      expect(q.text).toContain('l.is_hidden = false AND l.ai_suggested = false')
      expect(q.text).toContain('f.flagged_at IS NOT NULL')
      expect(q.text).toContain('f.account_id = l.account_id')
      expect(q.text).not.toContain('l.assigned_to')
      expect(q.values).toEqual(expect.arrayContaining([ACC, FROM, TO]))
    }
    expect(h.seen[2].text).toContain('c.account_id = l.account_id AND c.ad_id = l.ad_id')
    expect(h.seen[2].text).toContain('HAVING count(f.lead_id) > 0')
  })

  it('a personal report counts only that person\'s leads', async () => {
    await fakeLeadStats({ accountId: ACC, userId: AGENT, from: FROM, to: TO })
    for (const q of h.seen) {
      expect(q.text).toContain('l.assigned_to =')
      expect(q.values).toContain(AGENT)
    }
  })

  it('no table yet, or a read failure: null, the report carries on', async () => {
    h.fail = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await fakeLeadStats({ accountId: ACC, userId: null, from: FROM, to: TO })).toBeNull()
    spy.mockRestore()
  })
})

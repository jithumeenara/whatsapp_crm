import { describe, expect, it, vi } from 'vitest'

// The loader: sample questions are never counted, every query is this account's own,
// and the AI's own make-lead calls are counted apart so they cannot crowd out real questions.
const h = vi.hoisted(() => ({ sqls: [] as Array<{ text: string; values: unknown[] }>, profileWhere: null as Record<string, unknown> | null }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: (q: { strings?: string[]; sql?: string; text?: string; values: unknown[] }) => {
      h.sqls.push({ text: q.sql ?? q.text ?? '', values: q.values })
      if (/FILTER/.test(q.sql ?? '')) return Promise.resolve([{ made: 4, skipped: 9 }])
      return Promise.resolve([{ kind: 'assign', status: 'answered', created_at: new Date('2026-12-20T10:00:00Z'), notified_at: null, decided_at: new Date('2026-12-20T10:05:00Z'), decided_by: 'u1', decided_via: 'app', option: 'agent:u2', picked_user: 'u2', rec_user: 'u2', rec_verdict: null, closed_note: null }])
    },
    profile: { findMany: (a: { where: Record<string, unknown> }) => { h.profileWhere = a.where; return Promise.resolve([{ user_id: 'u1', full_name: 'Anitha' }]) } },
  },
}))

import { loadDecisionReport, SAMPLE_KEY } from './report'

describe('loadDecisionReport', () => {
  it('leaves sample questions out, scopes to the account, and counts AI-only rows apart', async () => {
    const r = await loadDecisionReport('acc-1', new Date('2026-12-28T10:00:00Z'))
    expect(h.sqls).toHaveLength(2)
    for (const q of h.sqls) {
      expect(q.text).toMatch(/d\.account_id = (\$\d+|\?)::uuid/)
      expect(q.text).toMatch(/d\.dedupe_key NOT LIKE/)
      expect(q.values).toContain('acc-1')
      expect(q.values).toContain(SAMPLE_KEY)
    }
    expect(h.sqls.some((q) => /NOT \(d\.kind = 'make_lead'/.test(q.text))).toBe(true)
    expect(h.profileWhere).toEqual({ account_id: 'acc-1', user_id: { in: ['u1'] } })
    expect(r.aiDecided).toEqual({ madeLead: 4, notAsked: 9 })
    expect(r.byPerson).toEqual([{ name: 'Anitha', answered: 1, medianMinutes: 5 }])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Prisma } from '@prisma/client'

/**
 * Lead AI step 2 — the sweep's score refresh. Every query is this
 * workspace's; the history keeps one entry per business day; a good lead
 * whose customer went quiet earns ONE alert to its owner, only inside
 * working hours; a missing migration costs a warning, never a crash.
 */

const NOW = new Date('2026-12-21T06:00:00Z') // 11:30 in Kolkata
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000)

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  rows: [] as Row[],
  stages: [] as Row[],
  overdue: [] as Row[],
  executed: [] as Prisma.Sql[],
  queried: [] as Prisma.Sql[],
  notify: [] as Record<string, unknown>[],
  failSelect: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: (q: Prisma.Sql) => {
      h.executed.push(q)
      return Promise.resolve(1)
    },
    $queryRaw: (q: Prisma.Sql) => {
      h.queried.push(q)
      if (q.sql.includes('conversation_memory')) return Promise.resolve(h.stages)
      if (h.failSelect) return Promise.reject(new Error('column "score_at" does not exist'))
      return Promise.resolve(h.rows)
    },
    followUp: { groupBy: () => Promise.resolve(h.overdue) },
  },
}))
vi.mock('@/lib/ai/temperature-store', () => ({ scoreOptions: () => Promise.resolve(['Hot', 'Warm', 'Cold']) }))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: (a: Record<string, unknown>) => {
    h.notify.push(a)
    return Promise.resolve({ stored: true, telegram: 'sent' })
  },
}))

import { pageByScore, refreshAccountPoints, storedPoints } from './lead-points-store'

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001'

function lead(over: Row = {}): Row {
  return {
    id: 'l1', title: 'Ravi - car loan', status: 'visited', score: 'Hot', lead_quality: null, call_outcome: null, ai_verdict: null,
    last_customer_at: daysAgo(1), converted_at: null, lost_at: null, contact_id: 'c1', assigned_to: 'u1', score_history: null,
    ...over,
  }
}

const updates = () => h.executed.filter((q) => q.sql.includes('score_history ='))

describe('refreshAccountPoints', () => {
  beforeEach(() => {
    h.rows = [lead()]
    h.stages = []
    h.overdue = []
    h.executed = []
    h.queried = []
    h.notify = []
    h.failSelect = false
  })

  it('every statement is scoped to this account; closed leads lose their score first', async () => {
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    for (const q of [...h.executed, ...h.queried]) {
      expect(q.sql).toContain('account_id =')
      expect(q.values).toContain(ACC)
    }
    expect(h.executed[0].sql).toMatch(/SET score_points = NULL[\s\S]*status = 'closed' OR converted_at IS NOT NULL OR lost_at IS NOT NULL/)
  })

  it('writes the score, its reasons and today in the business zone into the history', async () => {
    h.rows = [lead({ score_history: [{ d: '2026-12-14', p: 50 }, { d: '2026-12-21', p: 1 }] })]
    const r = await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    expect(r.scored).toBe(1)
    const u = updates()[0]
    // Rated Hot 25 + visited 15 + wrote yesterday 10 + base 30 = 80
    expect(u.values[0]).toBe(80)
    expect(JSON.parse(u.values[1] as string)[0]).toEqual({ points: 25, text: 'Rated Hot' })
    expect(JSON.parse(u.values[3] as string)).toEqual([{ d: '2026-12-14', p: 50 }, { d: '2026-12-21', p: 80 }])
    expect(u.values).toContain('l1')
    expect(u.values).toContain(ACC)
  })

  it('a chat reading of the same contact counts', async () => {
    h.stages = [{ contact_id: 'c1', stage: { stage: 'not_interested', reason: 'r', evidence: ['no thanks'], signals: ['said_no'], proposed: null, at: NOW.toISOString() } }]
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    expect(updates()[0].values[0]).toBe(40) // 80 - 25 - 15
  })

  it('a good lead quiet for 10 days: one alert to its owner, with a dedupe key per silence', async () => {
    h.rows = [lead({ last_customer_at: daysAgo(10) })]
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    expect(h.notify).toHaveLength(1)
    expect(h.notify[0]).toMatchObject({
      accountId: ACC, userId: 'u1', kind: 'reminder', leadId: 'l1', link: '/leads/l1',
      dedupeKey: `lead_cold:l1:${daysAgo(10).toISOString()}`,
    })
  })

  it('no alert outside working hours, for an unowned lead, or while the customer is still talking', async () => {
    h.rows = [lead({ last_customer_at: daysAgo(10) })]
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: false })
    h.rows = [lead({ last_customer_at: daysAgo(10), assigned_to: null })]
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    h.rows = [lead({ last_customer_at: daysAgo(2) })]
    await refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })
    expect(h.notify).toHaveLength(0)
  })

  it('a server without migration 242: no throw, nothing scored', async () => {
    h.failSelect = true
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(refreshAccountPoints({ accountId: ACC, now: NOW, tz: 'Asia/Kolkata', teamOpen: true })).resolves.toEqual({ scored: 0, warned: 0 })
    expect(updates()).toHaveLength(0)
    warn.mockRestore()
  })
})

describe('list helpers', () => {
  beforeEach(() => {
    h.queried = []
    h.rows = []
  })

  it('pageByScore orders only the given ids of this account, page size capped at 100', async () => {
    await pageByScore(ACC, ['l1', 'l2'], 0, 1000)
    const q = h.queried[0]
    expect(q.sql).toMatch(/ORDER BY score_points DESC NULLS LAST, created_at DESC/)
    expect(q.values).toEqual([ACC, 'l1', 'l2', 0, 100])
  })

  it('no ids: no query', async () => {
    expect(await pageByScore(ACC, [], 0, 25)).toEqual([])
    expect((await storedPoints(ACC, [])).size).toBe(0)
    expect(h.queried).toHaveLength(0)
  })
})

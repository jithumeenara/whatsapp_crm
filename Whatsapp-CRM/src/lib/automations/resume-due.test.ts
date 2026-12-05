import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The server's own minute sweep resumes waiting automation runs: each due
// row is claimed once (two sweeps never run the same row), one failing run
// does not stop the rest, and nothing throws.

const h = vi.hoisted(() => ({
  due: [] as Array<Record<string, unknown>>,
  claimed: new Set<string>(),
  resumed: [] as string[],
  failId: null as string | null,
  findFails: false,
  stale: [] as Array<{ id: string; context: unknown }>,
  expired: [] as string[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    automationPendingExecution: {
      findMany: async (q: { select?: unknown }) => {
        if (h.findFails) throw new Error('db down')
        // The stale-waits query selects id + context; the due query takes whole rows.
        if (q.select) return h.stale
        const left = h.due.filter((r) => !h.claimed.has(r.id as string))
        return left
      },
      updateMany: async (q: { where: { id: string | { in: string[] }; status: string }; data: { status: string } }) => {
        if (q.data.status === 'expired') { const ids = (q.where.id as { in: string[] }).in; h.expired.push(...ids); return { count: ids.length } }
        if (q.data.status === 'pending') return { count: 1 }
        const id = q.where.id as string
        if (h.claimed.has(id)) return { count: 0 }
        h.claimed.add(id)
        return { count: 1 }
      },
    },
  },
}))
vi.mock('@/lib/automations/engine', () => ({
  resumePendingExecution: async (p: { id: string }) => {
    if (p.id === h.failId) throw new Error('step failed')
    h.resumed.push(p.id)
  },
}))

import { resumeDueAutomationRuns } from './resume-due'

const row = (id: string) => ({ id, automation_id: 'a', account_id: 'acc', user_id: 'u', contact_id: 'c', log_id: null, parent_step_id: null, branch: null, next_step_position: 1, context: {} })

// The sweep loads the engine on demand; load it once up front so the first
// test is not timed on the module import.
beforeAll(async () => { await import('@/lib/automations/engine') }, 60_000)

beforeEach(() => { h.due = []; h.claimed = new Set(); h.resumed = []; h.failId = null; h.findFails = false; h.stale = []; h.expired = [] })

describe('resuming waiting automation runs', () => {
  it('resumes each due row once: a second sweep that sees the same rows runs none of them', async () => {
    h.due = [row('r1'), row('r2')]
    // (Sequential on purpose: vitest hangs on two concurrent dynamic imports of
    // one mocked module. The claim is a conditional update either way.)
    const a = await resumeDueAutomationRuns()
    const b = await resumeDueAutomationRuns()
    expect([a, b]).toEqual([2, 0])
    expect(h.resumed.sort()).toEqual(['r1', 'r2'])
  })
  it('one failing run does not stop the others', async () => {
    h.due = [row('r1'), row('r2'), row('r3')]
    h.failId = 'r2'
    expect(await resumeDueAutomationRuns()).toBe(2)
    expect(h.resumed).toEqual(['r1', 'r3'])
  })
  it('never throws when the database is down', async () => {
    h.findFails = true
    await expect(resumeDueAutomationRuns()).resolves.toBe(0)
  })
  it('a plain wait more than a day late is expired, not sent; an outcome wait never is', async () => {
    h.stale = [{ id: 'old-wait', context: {} }, { id: 'old-outcome', context: { wait_outcome: { step_id: 's' } } }]
    await resumeDueAutomationRuns()
    expect(h.expired).toEqual(['old-wait'])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const TAG = '11111111-1111-4111-8111-111111111111'
const { run, state, claimed, db } = vi.hoisted(() => {
  const run = vi.fn<(...args: unknown[]) => Promise<{ matched: number }>>(async () => ({ matched: 1 }))
  const state = { targeted: true }
  const claimed = new Set<string>()
  const db = {
    automation: { findMany: vi.fn() },
    contactTag: { findMany: vi.fn() },
    $queryRaw: vi.fn(async (_s: TemplateStringsArray, ...v: unknown[]) => {
      const key = `${v[0]}|${(v[2] as Date).toISOString()}`
      if (claimed.has(key)) return []
      claimed.add(key)
      return [{ automation_id: v[0] }]
    }),
    $executeRaw: vi.fn(async () => 1),
  }
  return { run, state, claimed, db }
})

vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('./engine', () => ({
  runAutomationsForTrigger: (...a: unknown[]) => run(...a),
  triggerMatches: (a: { id: string }, ctx: { vars?: { time_based_automation_id?: string } }) =>
    state.targeted ? ctx?.vars?.time_based_automation_id === a.id : true,
}))

import { AUDIENCE_CAP, sweepTimeBasedAutomations } from './time-based-sweep'

const NOW = new Date('2026-12-05T03:30:30Z') // 09:00 in Kolkata
const auto = (audience: unknown = { kind: 'none' }) => ({
  id: 'auto-1',
  account_id: 'acc-1',
  trigger_config: { schedule: { kind: 'daily', time: '09:00' }, audience },
})

beforeEach(() => {
  vi.clearAllMocks()
  claimed.clear()
  state.targeted = true
  db.automation.findMany.mockResolvedValue([auto()])
  db.contactTag.findMany.mockResolvedValue([])
})

describe('sweepTimeBasedAutomations', () => {
  it('does nothing while triggerMatches does not target one automation', async () => {
    state.targeted = false
    expect(await sweepTimeBasedAutomations(NOW)).toBe(0)
    expect(run).not.toHaveBeenCalled()
    expect(db.automation.findMany).not.toHaveBeenCalled()
  })

  it('runs a due slot once with no contact and names the automation', async () => {
    expect(await sweepTimeBasedAutomations(NOW)).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith({
      accountId: 'acc-1',
      triggerType: 'time_based',
      context: { vars: { time_based_automation_id: 'auto-1' } },
    })
  })

  it('a second sweep in the same minute does nothing', async () => {
    await sweepTimeBasedAutomations(NOW)
    expect(await sweepTimeBasedAutomations(new Date(NOW.getTime() + 20_000))).toBe(0)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does nothing when no slot is due', async () => {
    expect(await sweepTimeBasedAutomations(new Date('2026-12-05T05:00:00Z'))).toBe(0)
    expect(run).not.toHaveBeenCalled()
  })

  it('tag audience: scopes the query to the account and runs per contact', async () => {
    db.automation.findMany.mockResolvedValue([auto({ kind: 'tag', tag_id: TAG })])
    db.contactTag.findMany.mockResolvedValue([{ contact_id: 'c1' }, { contact_id: 'c2' }])
    await sweepTimeBasedAutomations(NOW)
    const where = db.contactTag.findMany.mock.calls[0][0].where
    expect(where.tag_id).toBe(TAG)
    expect(where.tag).toEqual({ account_id: 'acc-1' })
    expect(where.contact.account_id).toBe('acc-1')
    expect(where.contact.opt_in_status).toEqual({ not: 'opted_out' })
    expect(db.contactTag.findMany.mock.calls[0][0].take).toBe(AUDIENCE_CAP)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls.map((c) => (c as unknown as [{ contactId: string }])[0].contactId)).toEqual(['c1', 'c2'])
    expect(db.$executeRaw).toHaveBeenCalled()
  })

  it('tag audience: runs for every contact the capped query returns, in batches', async () => {
    db.automation.findMany.mockResolvedValue([auto({ kind: 'tag', tag_id: TAG })])
    db.contactTag.findMany.mockResolvedValue(Array.from({ length: 25 }, (_, i) => ({ contact_id: `c${i}` })))
    await sweepTimeBasedAutomations(NOW)
    expect(run).toHaveBeenCalledTimes(25)
  })

  it('never throws', async () => {
    db.automation.findMany.mockRejectedValue(new Error('db down'))
    expect(await sweepTimeBasedAutomations(NOW)).toBe(0)
  })
})

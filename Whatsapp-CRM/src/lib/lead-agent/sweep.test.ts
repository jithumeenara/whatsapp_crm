import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  open: true,
  leads: [{ id: 'l1' }, { id: 'l2' }] as Array<{ id: string }>,
  findManyArgs: [] as Array<Record<string, unknown>>,
  raw: [] as Array<{ sql: string; values: unknown[] }>,
  runThrowsFor: null as string | null,
  nudgeFor: new Set<string>(),
  buildDepsArgs: [] as Array<Record<string, unknown>>,
  claimed: [] as string[],
  push: vi.fn(),
  telegram: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentSettings: { findMany: () => Promise.resolve([{ account_id: 'acc' }]) },
    lead: {
      findMany: (a: Record<string, unknown>) => { h.findManyArgs.push(a); return Promise.resolve(h.leads) },
      count: () => Promise.resolve(2),
    },
    leadSettings: { findUnique: () => Promise.resolve({ sla_warn_hours: 24 }) },
    leadAgentAction: { count: () => Promise.resolve(1) },
    followUp: { count: () => Promise.resolve(1) },
    profile: { findMany: () => Promise.resolve([{ user_id: 'boss' }]) },
    $executeRaw: (q: { strings: string[]; values: unknown[] }) => { h.raw.push({ sql: q.strings.join('?'), values: q.values }); return Promise.resolve(1) },
  },
}))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: (_n: string, fn: () => unknown) => fn() }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: h.open, hours: null, back: null }) }))
vi.mock('./store', () => ({
  getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: null, templateLanguage: null }),
  claimAction: (a: { action: string }) => { h.claimed.push(a.action); return Promise.resolve('claim-id') },
}))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: () => Promise.resolve({ facts: {}, chat: {} }),
  buildDeps: (a: Record<string, unknown>) => { h.buildDepsArgs.push(a); return Promise.resolve({}) },
}))
vi.mock('./run', () => ({
  runLead: () => {
    const id = (h.buildDepsArgs.at(-1)?.lead as { id: string }).id
    if (h.runThrowsFor === id) return Promise.reject(new Error('boom'))
    return Promise.resolve({ logged: h.nudgeFor.has(id) ? [{ action: 'nudge', status: 'done' }] : [] })
  },
}))
vi.mock('@/lib/push', () => ({ sendPushToUser: (...a: unknown[]) => h.push(...a) }))
vi.mock('@/lib/ai/staff-telegram', () => ({ sendTelegramAdminNotice: (...a: unknown[]) => h.telegram(...a) }))

import { COOLDOWN_HOURS, sweepAccount } from './sweep'

// 11:00 in Asia/Kolkata (after the 9:00 brief time)
const NOW = new Date('2026-12-06T05:30:00Z')

beforeEach(() => {
  h.open = true; h.findManyArgs = []; h.raw = []; h.runThrowsFor = null; h.nudgeFor = new Set(); h.buildDepsArgs = []; h.claimed = []
  h.push.mockReset().mockResolvedValue(undefined); h.telegram.mockReset().mockResolvedValue(undefined)
})

describe('sweep picks leads by when the agent last looked, not by when it last logged', () => {
  it('orders by lead_agent_checked_at (never-checked first), then oldest; skips leads checked inside the cooldown', async () => {
    await sweepAccount('acc', NOW)
    const q = h.findManyArgs[0] as { where: Record<string, unknown>; orderBy: unknown }
    expect(q.orderBy).toEqual([{ lead_agent_checked_at: { sort: 'asc', nulls: 'first' } }, { updated_at: 'asc' }])
    expect(q.where).toMatchObject({ account_id: 'acc', OR: [{ lead_agent_checked_at: null }, { lead_agent_checked_at: { lt: new Date(NOW.getTime() - COOLDOWN_HOURS * 3_600_000) } }] })
  })
  it('stamps every lead it took — also one that failed — with raw SQL that leaves updated_at alone', async () => {
    h.runThrowsFor = 'l1'
    await sweepAccount('acc', NOW)
    const stamps = h.raw.filter((r) => /lead_agent_checked_at/.test(r.sql))
    expect(stamps.map((s) => s.values[1]).sort()).toEqual(['l1', 'l2'])
    for (const s of stamps) {
      expect(s.sql).not.toMatch(/updated_at/)
      expect(s.sql).toMatch(/account_id = /)
      expect(s.values[2]).toBe('acc')
    }
  })
})

describe('outward work only while the team is open', () => {
  it('open: the Telegram nudge and the morning brief go out', async () => {
    h.nudgeFor = new Set(['l1'])
    await sweepAccount('acc', NOW)
    expect(h.buildDepsArgs.every((a) => a.teamOpen === true)).toBe(true)
    expect(h.claimed).toEqual(expect.arrayContaining(['tg_nudge', 'daily_brief']))
    expect(h.telegram).toHaveBeenCalled()
    expect(h.push).toHaveBeenCalled()
  })
  it('closed: no Telegram, no push, no brief claimed — and the leads are still stamped', async () => {
    h.open = false
    h.nudgeFor = new Set(['l1'])
    await sweepAccount('acc', NOW)
    expect(h.buildDepsArgs.every((a) => a.teamOpen === false)).toBe(true)
    expect(h.telegram).not.toHaveBeenCalled()
    expect(h.push).not.toHaveBeenCalled()
    expect(h.claimed).toEqual([])
    expect(h.raw.filter((r) => /lead_agent_checked_at/.test(r.sql))).toHaveLength(2)
  })
})

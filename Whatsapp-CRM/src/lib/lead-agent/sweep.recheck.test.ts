import { beforeEach, describe, expect, it, vi } from 'vitest'
// Step 6e: a lead whose message waits for the customer's hour is looked at again by then, not only after the 3-hour cooldown.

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
  recheckFor: new Map<string, Date>(),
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
    return Promise.resolve({ logged: [], practiced: [], ...(h.recheckFor.has(id) ? { recheckAt: h.recheckFor.get(id) } : {}) })
  },
}))
vi.mock('@/lib/push', () => ({ sendPushToUser: (...a: unknown[]) => h.push(...a) }))
vi.mock('@/lib/ai/staff-telegram', () => ({ sendTelegramAdminNotice: (...a: unknown[]) => h.telegram(...a) }))

import { COOLDOWN_HOURS, sweepAccount } from './sweep'

// 11:00 in Asia/Kolkata (after the 9:00 brief time)
const NOW = new Date('2026-12-06T05:30:00Z')

beforeEach(() => {
  h.open = true; h.findManyArgs = []; h.raw = []; h.runThrowsFor = null; h.nudgeFor = new Set(); h.buildDepsArgs = []; h.claimed = []; h.recheckFor = new Map()
  h.push.mockReset().mockResolvedValue(undefined); h.telegram.mockReset().mockResolvedValue(undefined)
})

describe('held for the customer\'s hour', () => {
  it('the held lead is stamped so it falls due half an hour before their hour; the others as usual', async () => {
    // 11:00 Kolkata now; the customer's hour is 12:30, so look again at 12:00 (06:30 UTC).
    const recheck = new Date('2026-12-06T06:30:00Z')
    h.recheckFor.set('l1', recheck)
    await sweepAccount('acc', NOW)
    const stamps = new Map(h.raw.filter((r) => /lead_agent_checked_at/.test(r.sql)).map((s) => [s.values[1], s.values[0]]))
    expect(stamps.get('l1')).toBe(new Date(recheck.getTime() - COOLDOWN_HOURS * 3_600_000).toISOString())
    expect(stamps.get('l2')).toBe(NOW.toISOString())
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
// Step 7b: a lead that may be fake is not worked by Lead AI (no assign, no follow-up, not even its facts gathered), but is still stamped as looked at.

const h = vi.hoisted(() => ({
  leads: [{ id: 'l1', contact_id: 'c1' }, { id: 'l2', contact_id: 'c2' }, { id: 'l3', contact_id: null }] as Array<{ id: string; contact_id: string | null }>,
  contacts: new Map<string, { phone: string; name: string; email: string | null }>(),
  raw: [] as Array<{ sql: string; values: unknown[] }>,
  ran: [] as string[],
  checked: [] as Array<{ leadId: string; reasons: string[] }>,
  buildDepsArgs: [] as Array<Record<string, unknown>>,
  gathered: [] as string[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentSettings: { findMany: () => Promise.resolve([{ account_id: 'acc' }]) },
    lead: {
      findMany: () => Promise.resolve(h.leads),
      count: () => Promise.resolve(1),
      findFirst: (a: { where: { id: string; account_id: string } }) => {
        expect(a.where.account_id).toBe('acc')
        const l = h.leads.find((x) => x.id === a.where.id)
        return Promise.resolve(l ? { contact_id: l.contact_id, person_id: null, created_at: NOW } : null)
      },
    },
    leadSettings: { findUnique: () => Promise.resolve({ sla_warn_hours: 24 }) },
    leadAgentAction: { count: () => Promise.resolve(1) },
    followUp: { count: () => Promise.resolve(1) },
    profile: { findMany: () => Promise.resolve([]) },
    contact: {
      findFirst: (a: { where: { id: string; account_id: string } }) => {
        expect(a.where.account_id).toBe('acc')
        return Promise.resolve(h.contacts.get(a.where.id) ?? null)
      },
    },
    $executeRaw: (q: { strings: string[]; values: unknown[] }) => { h.raw.push({ sql: q.strings.join('?'), values: q.values }); return Promise.resolve(1) },
  },
}))
vi.mock('@/lib/audit/actors', () => ({ withJobAudit: (_n: string, fn: () => unknown) => fn() }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('./store', () => ({
  getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: null, templateLanguage: null }),
  claimAction: () => Promise.resolve('claim-id'),
}))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: (l: { id: string }) => { h.gathered.push(l.id); return Promise.resolve({ facts: {}, chat: {} }) },
  buildDeps: (a: { lead: { id: string } }) => { h.buildDepsArgs.push(a); return Promise.resolve({}) },
}))
vi.mock('./fake-lead', async (orig) => {
  const real = await orig<typeof import('./fake-lead')>()
  return {
    ...real,
    recordFakeCheck: (_a: string, leadId: string, reasons: string[]) => { h.checked.push({ leadId, reasons }); return Promise.resolve(reasons.length > 0) },
  }
})
vi.mock('./run', () => ({
  runLead: () => {
    h.ran.push((h.buildDepsArgs.at(-1)?.lead as { id: string }).id)
    return Promise.resolve({ logged: [], practiced: [] })
  },
}))
vi.mock('./win-back', () => ({ winBackRound: () => Promise.resolve({ drafted: 0 }) }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => Promise.resolve() }))
vi.mock('@/lib/ai/staff-telegram', () => ({ sendTelegramAdminNotice: () => Promise.resolve() }))

import { sweepAccount } from './sweep'

const NOW = new Date('2026-12-06T05:30:00Z')


beforeEach(() => {
  h.raw = []; h.ran = []; h.checked = []; h.buildDepsArgs = []; h.gathered = []
  h.contacts = new Map([
    ['c1', { phone: '9999999999', name: 'test', email: null }],
    ['c2', { phone: '+91 98470 12345', name: 'Anu Joseph', email: 'anu@gmail.com' }],
  ])
})

const stamped = () => h.raw.filter((r) => /lead_agent_checked_at/.test(r.sql)).map((r) => r.values[1])

describe('may be fake', () => {
  it('the fake-looking lead is skipped; the real one and the one with no contact are worked; all are stamped', async () => {
    await sweepAccount('acc', NOW)
    expect(h.ran).toEqual(['l2', 'l3'])
    expect(h.gathered).toEqual(['l2', 'l3'])
    expect(h.checked.map((c) => c.leadId)).toEqual(['l1', 'l2'])
    expect(h.checked[0].reasons.length).toBe(2)
    expect(stamped()).toEqual(['l1', 'l2', 'l3'])
  })
})

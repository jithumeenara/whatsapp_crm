import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ reach: 1, sent: [] as string[] }))
vi.mock('@/lib/db', async () => ({ prisma: (await import('./testkit')).fakePrisma }))
vi.mock('./delivery', () => ({
  deliverAsks: (_a: string, asks: Array<{ decisionId: string }>) => { h.sent.push(...asks.map((x) => x.decisionId)); return Promise.resolve(h.reach) },
  markDecided: () => Promise.resolve(),
  loadDelivery: () => Promise.resolve(null),
}))
vi.mock('./recommend', () => ({
  recommendAssignees: () => Promise.resolve({ ranked: [{ userId: 'a1', available: true, why: 'online' }], options: [{ key: 'agent:a1', label: 'Ravi' }, { key: 'pool', label: 'Leave in pool' }] }),
}))

import { db, resetDb } from './testkit'
import { raiseAssign, raiseUnknownAnswer } from './raise'
import { DECISION_DEFAULTS } from './settings'

const now = new Date('2026-12-07T10:00:00Z')
const settings = { ...DECISION_DEFAULTS, enabled: true }
const unknown = (id: string, askedAt = now) => raiseUnknownAnswer({
  accountId: 'acc', lead: { id, contact_id: null }, customerName: 'Anu', channelLabel: 'WhatsApp', conversationId: 'cv1',
  customerQuestion: 'What is the fee?', askedAt, settings, now,
})
const assign = (id: string) => raiseAssign({
  accountId: 'acc', lead: { id, title: 'Anu', source: 'whatsapp', contact_id: null }, customerName: 'Anu', conversationId: null,
  why: 'Nobody online', dayKey: '2026-12-07', settings, now: new Date(),
})

beforeEach(() => { resetDb(); h.reach = 1; h.sent = [] })

describe('accuracy #1: raising a question', () => {
  it('reports "asked" and starts the clocks only when somebody was reached', async () => {
    expect(await unknown('l1')).toBe('asked')
    expect(db.leadAgentDecision.rows[0].notified_at).toEqual(now)
    expect(db.leadAgentDecision.rows[0].default_at).not.toBeNull()
  })
  it('a question that reached nobody is kept for the sweep, with no clocks, and does not claim to have asked', async () => {
    h.reach = 0
    expect(await unknown('l2')).toBe('queued')
    expect(db.leadAgentDecision.rows[0].notified_at).toBeNull()
    expect(db.leadAgentDecision.rows[0].escalate_at).toBeNull()
    expect(db.leadAgentDecision.rows[0].default_at).toBeNull()
  })
  it('an assign question that reached nobody stays open and unstamped (the lead stays in the pool)', async () => {
    h.reach = 0
    expect(await assign('l3')).toBe('asked')
    expect(db.leadAgentDecision.rows[0].status).toBe('pending')
    expect(db.leadAgentDecision.rows[0].notified_at).toBeNull()
  })
})

describe('low: at most five urgent assign questions an hour', () => {
  it('the sixth is held back to be sent in a group, not sent at once', async () => {
    for (let i = 1; i <= 6; i++) await assign(`lead${i}`)
    const rows = db.leadAgentDecision.rows
    expect(rows).toHaveLength(6)
    expect(rows.filter((r) => r.urgent === true)).toHaveLength(5)
    expect(rows[5].urgent).toBe(false)
    expect(h.sent).toHaveLength(5)
  })
})

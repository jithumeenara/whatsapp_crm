import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * When a customer cancels or moves their call back through the assistant,
 * the agent it is assigned to must hear of it — otherwise they ring at the
 * old time, or ring somebody who said no. Once per change (dedupe key), and
 * nothing when the change did not happen.
 */

const pending = { id: 'f1', lead_id: 'l1', assigned_to: 'a1', due_at: new Date(Date.now() + 86_400_000), title: 'Call back — Tue 8 Dec, 10:00', note: 'The customer asked for this.' }
const db = { found: pending as typeof pending | null, updateCount: 1 }
const notified: Array<Record<string, unknown>> = []

function model(overrides: Record<string, unknown>) {
  return new Proxy(overrides, { get: (t, k: string) => (k in t ? t[k] : async () => null) })
}

vi.mock('@/lib/db', () => ({
  prisma: new Proxy({
    companyProfile: model({ findUnique: async () => ({ timezone: 'Asia/Kolkata' }) }),
    followUp: model({
      findMany: async () => (db.found ? [db.found] : []),
      updateMany: async () => ({ count: db.updateCount }),
    }),
    leadActivity: model({ create: async () => ({}) }),
  } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : model({})) }),
}))
vi.mock('@/lib/audit/actors', () => ({ agentRecordWritten: async () => {}, agentToolCalled: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: async (input: Record<string, unknown>) => { notified.push(input); return { stored: true } },
}))

const { runCustomerTool } = await import('./customer-tools')

const ctx = { accountId: 'acc', contactId: 'ct1', conversationId: 'c1', userId: 'u1' }
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)

beforeEach(() => {
  db.found = pending
  db.updateCount = 1
  notified.length = 0
})

describe('call back changes tell the assigned agent', () => {
  it('a cancelled call back notifies its agent once', async () => {
    const out = (await runCustomerTool('cancel_callback', {}, ctx)) as Record<string, unknown>
    expect(out.cancelled).toBe(true)
    expect(notified).toHaveLength(1)
    expect(notified[0]).toMatchObject({ accountId: 'acc', userId: 'a1', kind: 'callback_cancelled', leadId: 'l1', conversationId: 'c1', dedupeKey: 'callback_cancelled:f1' })
  })

  it('a moved call back notifies its agent with the new time', async () => {
    const out = (await runCustomerTool('reschedule_callback', { date: inDays(2), time: '16:00' }, ctx)) as Record<string, unknown>
    expect(out.moved).toBe(true)
    expect(notified).toHaveLength(1)
    expect(notified[0]).toMatchObject({ userId: 'a1', kind: 'callback_moved', leadId: 'l1' })
    expect(String(notified[0].dedupeKey)).toMatch(/^callback_moved:f1:/)
    expect(String(notified[0].title)).toContain(String(out.when))
  })

  it('nothing is sent when the change did not happen', async () => {
    db.updateCount = 0
    await runCustomerTool('cancel_callback', {}, ctx)
    await runCustomerTool('reschedule_callback', { date: inDays(2), time: '16:00' }, ctx)
    expect(notified).toHaveLength(0)
  })

  it('a call back with no agent sends nothing', async () => {
    db.found = { ...pending, assigned_to: null as unknown as string }
    await runCustomerTool('cancel_callback', {}, ctx)
    expect(notified).toHaveLength(0)
  })
})

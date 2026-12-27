import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Bug (SP Fort, 27 Dec 2026, 4:00 pm): the assistant told the customer
 * "our team will contact you" about an MRI price. The only thing that
 * followed was an alert, and it reached nobody ("WhatsApp alerts are off;
 * nobody reachable on Telegram"). No follow-up was written, so nothing in
 * the CRM would ever bring the promise back up. A promise of a call must
 * leave a call in somebody's list — once per conversation, not once per
 * reply.
 */
const h = vi.hoisted(() => ({
  conversation: { id: 'conv', contact_id: 'c1', assigned_agent_id: 'agent1' } as null | { id: string; contact_id: string; assigned_agent_id: string | null },
  existing: null as null | { id: string },
  created: [] as Array<Record<string, unknown>>,
  updated: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  locks: 0,
  lookups: [] as Array<Record<string, unknown>>,
}))

const tx = {
  $executeRaw: async () => {
    h.locks++
    return 1
  },
  followUp: {
    findFirst: async (a: { where: Record<string, unknown> }) => {
      h.lookups.push(a.where)
      return h.existing
    },
    create: async (a: { data: Record<string, unknown> }) => {
      h.created.push(a.data)
      return { id: 'f-new' }
    },
  },
}

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findFirst: async () => h.conversation },
    profile: {
      findMany: async () => [
        { working_hours: { timezone: 'Asia/Kolkata', days: { mon: [{ start: '09:00', end: '17:00' }], tue: [{ start: '09:00', end: '17:00' }], wed: [{ start: '09:00', end: '17:00' }], thu: [{ start: '09:00', end: '17:00' }], fri: [{ start: '09:00', end: '17:00' }], sat: [{ start: '09:00', end: '17:00' }], sun: [{ start: '09:00', end: '17:00' }] } } },
      ],
    },
    account: { findUnique: async () => ({ owner_user_id: 'owner' }) },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    followUp: {
      updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        h.updated.push(a)
        return { count: 1 }
      },
    },
  },
}))

const { keepContactPromise, closePromiseFollowUps, PROMISE_TITLE } = await import('./promise-follow-up')

beforeEach(() => {
  h.conversation = { id: 'conv', contact_id: 'c1', assigned_agent_id: 'agent1' }
  h.existing = null
  h.created = []
  h.updated = []
  h.locks = 0
  h.lookups = []
})

describe('keepContactPromise', () => {
  it('writes one call back for the promise, in working hours, for the chat owner', async () => {
    // Sun 27 Dec 2026, 4:00 pm in Kolkata.
    const now = new Date('2026-12-27T10:30:00Z')
    const r = await keepContactPromise({ accountId: 'acc', conversationId: 'conv', customerMessage: 'MRI ചാർജ് എത്ര?', now })
    expect(r).toEqual({ followUpId: 'f-new', created: true })
    expect(h.created).toHaveLength(1)
    const row = h.created[0]
    expect(row.account_id).toBe('acc')
    expect(row.contact_id).toBe('c1')
    expect(row.title).toBe(PROMISE_TITLE)
    expect(row.user_id).toBe('owner')
    expect(row.assigned_to).toBe('agent1')
    expect(String(row.note)).toContain('MRI ചാർജ് എത്ര?')
    const due = row.due_at as Date
    expect(due.getTime()).toBeGreaterThan(now.getTime())
    expect(h.locks).toBe(1)
  })

  it('a second promise in the same chat adds nothing', async () => {
    h.existing = { id: 'f-old' }
    const r = await keepContactPromise({ accountId: 'acc', conversationId: 'conv', customerMessage: 'x' })
    expect(r).toEqual({ followUpId: 'f-old', created: false })
    expect(h.created).toHaveLength(0)
  })

  it('another account’s conversation is never touched', async () => {
    h.conversation = null
    expect(await keepContactPromise({ accountId: 'acc', conversationId: 'other', customerMessage: 'x' })).toBeNull()
    expect(h.created).toHaveLength(0)
  })
})

// Review 2026-12-27: the customer named a time this turn (schedule_callback
// wrote "Call back — Mon 10:00"), then the reply said "our team will call\n// you at 10": a second, earlier call must not be added.
describe('an arranged call back is enough', () => {
  // Owner OK 2026-12-27: only a call back near enough to keep "we will
  // contact you soon" counts. Live test: a call back set for 1 Jan (and one
  // two days overdue) stopped a new one, so the CT-price promise had nobody.
  it('an open call back due soon counts, not only the placeholder', async () => {
    const now = new Date('2026-12-27T11:27:00Z')
    await keepContactPromise({ accountId: 'acc', conversationId: 'conv', customerMessage: 'x', now })
    expect(h.lookups[0]).toEqual({
      account_id: 'acc', contact_id: 'c1', status: 'pending',
      OR: [
        { title: PROMISE_TITLE },
        { title: { startsWith: 'Call back' }, due_at: { gte: new Date('2026-12-27T09:27:00Z'), lte: new Date('2026-12-28T11:27:00Z') } },
        { title: { startsWith: 'Call back' }, created_at: { gte: new Date('2026-12-26T11:27:00Z') } },
      ],
    })
  })

  it('a call back days away or long overdue does not keep a promise made now', async () => {
    const now = new Date('2026-12-27T11:27:00Z')
    await keepContactPromise({ accountId: 'acc', conversationId: 'conv', customerMessage: 'x', now })
    const window = (h.lookups[0].OR as Array<{ due_at?: { gte: Date; lte: Date } }>)[1].due_at!
    const jan1 = new Date('2027-01-01T04:30:00Z')
    const dec25 = new Date('2026-12-25T04:30:00Z')
    expect(jan1 > window.lte).toBe(true)
    expect(dec25 < window.gte).toBe(true)
  })

  it('the placeholder is not itself a "Call back", so time buttons are still offered later', () => {
    // advance-offers.ts giveUp() skips asking when a "Call back…" row is open.
    expect(PROMISE_TITLE.startsWith('Call back')).toBe(false)
  })
})

describe('a time arranged in this chat', () => {
  // "Call me Tuesday at 10": schedule_callback wrote it, then this reply or
  // the next said "our team will call you on Tuesday". Tuesday is past the
  // 24-hour window, but the row was just made, so it keeps the promise.
  // A schedule_callback that failed (a past time, a failed save) wrote no
  // row, so the placeholder is still written (review 2026-12-27).
  it('a call back created in the last day counts whenever it is due', async () => {
    const now = new Date('2026-12-27T11:27:00Z')
    await keepContactPromise({ accountId: 'acc', conversationId: 'conv', customerMessage: 'x', now })
    const recent = (h.lookups[0].OR as Array<{ created_at?: { gte: Date } }>)[2].created_at!
    expect(recent.gte).toEqual(new Date('2026-12-26T11:27:00Z'))
  })
})

describe('closePromiseFollowUps', () => {
  it('closes only this contact’s open promise rows in this account', async () => {
    await closePromiseFollowUps('acc', 'c1')
    expect(h.updated).toHaveLength(1)
    expect(h.updated[0].where).toEqual({ account_id: 'acc', contact_id: 'c1', status: 'pending', title: PROMISE_TITLE })
    expect(h.updated[0].data.status).toBe('skipped')
  })
})

describe('wiring', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
  it('the assistant’s reply and the chatbot AI step both keep the promise', () => {
    expect(read('src/lib/ai/auto-reply.ts')).toMatch(/keepContactPromise\(/)
    expect(read('src/lib/flows/engine.ts')).toMatch(/keepContactPromise\(/)
  })
  it('a time the customer names replaces the placeholder call back', () => {
    expect(read('src/lib/ai/customer-tools.ts')).toMatch(/closePromiseFollowUps\(/)
    // Offered times (ask-callback) write their own row: the placeholder goes too.
    expect(read('src/lib/agents/ask-callback.ts')).toMatch(/closePromiseFollowUps\(/)
  })
})

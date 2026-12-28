import { beforeEach, describe, expect, it, vi } from 'vitest'

// Lead AI step 7c: when a merge carries the other record's "stop" over, the kept contact's
// consent history says so, with who merged.
const h = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  logged: [] as unknown[][],
}))

const anyModel = new Proxy({}, {
  get: () => ({
    updateMany: async () => ({ count: 0 }),
    findMany: async () => [],
    findFirst: async () => null,
    deleteMany: async () => ({ count: 0 }),
    createMany: async () => ({ count: 0 }),
    create: async () => ({ id: 'x' }),
    update: async () => ({}),
    count: async () => 0,
    upsert: async () => ({}),
  }),
})
vi.mock('@/lib/db', () => {
  const tx = new Proxy({}, {
    get: (_t, model: string) => {
      if (model === 'contact') return { update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(h.rows[where.id], data) }
      if (model.startsWith('$')) return async () => []
      return (anyModel as Record<string, unknown>)[model]
    },
  })
  return {
    prisma: {
      contact: {
        findFirst: async ({ where }: { where: { id: string } }) => h.rows[where.id] ?? null,
        findUnique: async ({ where }: { where: { id: string } }) => h.rows[where.id] ?? null,
      },
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    },
  }
})
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/broadcasts/opt-out', () => ({ logConsent: (...a: unknown[]) => { h.logged.push(a); return Promise.resolve() } }))

import { mergeContacts } from './merge'

const row = (id: string, opt: string) => ({ id, account_id: 'acc', name: id, phone: `+9198470${id.length}2345`, opt_in_status: opt, opted_out_at: null, instagram_id: null, facebook_id: null, telegram_id: null, merged_into_contact_id: null })

beforeEach(() => { h.logged = [] })

describe('merge and consent history', () => {
  it('the other record had stopped: recorded on the kept contact, by the person who merged', async () => {
    h.rows = { keep: row('keep', 'opted_in'), gone: row('gone', 'opted_out') }
    await mergeContacts({ accountId: 'acc', userId: 'u1', survivorId: 'keep', mergedId: 'gone' })
    expect(h.rows.keep.opt_in_status).toBe('opted_out')
    expect(h.logged).toHaveLength(1)
    expect(h.logged[0].slice(0, 4)).toEqual(['acc', 'keep', 'opted_out', 'merge'])
    expect(h.logged[0][5]).toBe('u1')
  })

  it('automatic merge (consentBy null): recorded with nobody named, not the stand-in user', async () => {
    h.rows = { keep: row('keep', 'opted_in'), gone: row('gone', 'opted_out') }
    await mergeContacts({ accountId: 'acc', userId: 'first-owner', consentBy: null, survivorId: 'keep', mergedId: 'gone' })
    expect(h.logged).toHaveLength(1)
    expect(h.logged[0].slice(0, 4)).toEqual(['acc', 'keep', 'opted_out', 'merge'])
    expect(h.logged[0][5]).toBeUndefined()
  })

  it('nothing carried over: nothing recorded', async () => {
    h.rows = { keep: row('keep', 'opted_out'), gone: row('gone', 'opted_out') }
    await mergeContacts({ accountId: 'acc', userId: 'u1', survivorId: 'keep', mergedId: 'gone' })
    expect(h.logged).toEqual([])
  })
})

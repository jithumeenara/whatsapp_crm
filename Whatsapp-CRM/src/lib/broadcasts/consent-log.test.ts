import { beforeEach, describe, expect, it, vi } from 'vitest'

// S8 / DPDP: every change of marketing consent is kept as history (who,
// which way, how, when) — the contact row alone keeps only the latest.

const h = vi.hoisted(() => ({
  count: 1,
  events: [] as unknown[][],
  sql: [] as string[],
  failLog: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { updateMany: async () => ({ count: h.count }) },
    $executeRaw: async (q: { values?: unknown[]; strings?: readonly string[] }) => {
      if (h.failLog) throw new Error('relation "contact_consent_events" does not exist')
      h.events.push(q.values ?? [])
      h.sql.push((q.strings ?? []).join('?'))
      return 1
    },
  },
}))

import { setMarketingConsent } from './opt-out'

beforeEach(() => {
  h.count = 1
  h.events = []
  h.sql = []
  h.failLog = false
})

describe('consent history', () => {
  it('a STOP that changed the contact is recorded with its source and time', async () => {
    const at = new Date('2026-12-20T09:00:00Z')
    expect(await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'stop', source: 'stop_keyword', at })).toBe(true)
    expect(h.events).toEqual([['acc', 'opted_out', 'stop_keyword', at, 'c1', 'acc']])
    // The phone is copied from that contact, in this account only.
    expect(h.sql[0]).toMatch(/left\(c\.phone, 32\)/)
    expect(h.sql[0]).toMatch(/WHERE c\.id = \?::uuid AND c\.account_id = \?::uuid/)
  })

  it('START is recorded too', async () => {
    await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'start', source: 'meta_stop_button' })
    expect(h.events[0].slice(0, 3)).toEqual(['acc', 'opted_in', 'meta_stop_button'])
    expect(h.events[0].slice(4)).toEqual(['c1', 'acc'])
  })

  it('nothing changed (already out): nothing recorded', async () => {
    h.count = 0
    expect(await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'stop', source: 'stop_keyword' })).toBe(false)
    expect(h.events).toEqual([])
  })

  it('a server without the table still opts the person out', async () => {
    h.failLog = true
    expect(await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'stop', source: 'stop_keyword' })).toBe(true)
  })
})

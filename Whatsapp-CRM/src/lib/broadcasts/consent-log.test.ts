import { beforeEach, describe, expect, it, vi } from 'vitest'

// S8 / DPDP: every change of marketing consent is kept as history (who,
// which way, how, when) — the contact row alone keeps only the latest.

const h = vi.hoisted(() => ({
  count: 1,
  events: [] as unknown[][],
  failLog: false,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { updateMany: async () => ({ count: h.count }) },
    $executeRaw: async (q: { values?: unknown[] }) => {
      if (h.failLog) throw new Error('relation "contact_consent_events" does not exist')
      h.events.push(q.values ?? [])
      return 1
    },
  },
}))

import { setMarketingConsent } from './opt-out'

beforeEach(() => {
  h.count = 1
  h.events = []
  h.failLog = false
})

describe('consent history', () => {
  it('a STOP that changed the contact is recorded with its source and time', async () => {
    const at = new Date('2026-12-20T09:00:00Z')
    expect(await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'stop', source: 'stop_keyword', at })).toBe(true)
    expect(h.events).toEqual([['acc', 'c1', 'opted_out', 'stop_keyword', at]])
  })

  it('START is recorded too', async () => {
    await setMarketingConsent({ accountId: 'acc', contactId: 'c1', intent: 'start', source: 'meta_stop_button' })
    expect(h.events[0].slice(0, 4)).toEqual(['acc', 'c1', 'opted_in', 'meta_stop_button'])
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

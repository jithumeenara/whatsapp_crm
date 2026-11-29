import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (multi-number audit, 2026-11-29): with numbers on two WhatsApp
 * Business Accounts, a template was found by name alone — the Inbox could
 * send WABA B's row from a number on WABA A, and a broadcast could pair a
 * template with a number whose WABA does not have it. Both fail at Meta.
 */

type Row = { id: string; account_id: string; name: string; language: string; waba_id: string | null }
const h = vi.hoisted(() => ({ rows: [] as Row[] }))

function matches(r: Row, where: Record<string, unknown>) {
  return Object.entries(where).every(([k, v]) => (r as Record<string, unknown>)[k] === v)
}
vi.mock('@/lib/db', () => ({
  prisma: {
    messageTemplate: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => h.rows.find((r) => matches(r, where)) ?? null,
      findMany: async ({ where }: { where: Record<string, unknown> }) => h.rows.filter((r) => matches(r, where)),
    },
  },
}))

import { findTemplateForWaba, templateOnlyOnOtherWabas } from './template-waba'

const row = (id: string, waba_id: string | null, account_id = 'acc'): Row => ({ id, account_id, name: 'offer', language: 'en_US', waba_id })
const q = (wabaId: string | null) => ({ accountId: 'acc', name: 'offer', language: 'en_US', wabaId })

beforeEach(() => { h.rows = [] })

describe('findTemplateForWaba', () => {
  it("picks the sending number's own WABA row, not another WABA's", async () => {
    h.rows = [row('b', 'waba-B'), row('a', 'waba-A')]
    expect((await findTemplateForWaba(q('waba-A')))?.id).toBe('a')
  })
  it('never falls back to another WABA', async () => {
    h.rows = [row('b', 'waba-B')]
    expect(await findTemplateForWaba(q('waba-A'))).toBeNull()
  })
  it('an old row without a WABA still counts', async () => {
    h.rows = [row('old', null)]
    expect((await findTemplateForWaba(q('waba-A')))?.id).toBe('old')
  })
  it("never another workspace's row", async () => {
    h.rows = [row('x', 'waba-A', 'other-acc')]
    expect(await findTemplateForWaba(q('waba-A'))).toBeNull()
  })
})

describe('templateOnlyOnOtherWabas', () => {
  it('true when the template exists only under another WABA', async () => {
    h.rows = [row('b', 'waba-B')]
    expect(await templateOnlyOnOtherWabas(q('waba-A'))).toBe(true)
  })
  it('false when it is on this WABA, or an old row has no WABA', async () => {
    h.rows = [row('b', 'waba-B'), row('a', 'waba-A')]
    expect(await templateOnlyOnOtherWabas(q('waba-A'))).toBe(false)
    h.rows = [row('old', null)]
    expect(await templateOnlyOnOtherWabas(q('waba-A'))).toBe(false)
  })
  it('false when the template is not stored here at all (Meta decides)', async () => {
    expect(await templateOnlyOnOtherWabas(q('waba-A'))).toBe(false)
  })
})

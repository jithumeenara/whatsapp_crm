import { describe, expect, it, vi } from 'vitest'

/**
 * Review finding (2026-12-07): "New link" re-adds the number, and the upsert
 * cleared verified_at. A number that finished linking a moment after the list
 * loaded was unlinked again by the click. A linked number is never reset by
 * an add; the caller is told it is already linked.
 */
const sql: string[] = []
let insertReturns: Array<{ id: string }> = []

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { strings?: string[]; sql?: string }) => {
      const text = q.sql ?? (q.strings ?? []).join('?')
      sql.push(text)
      if (/count\(\*\)/i.test(text)) return [{ n: 0 }]
      return insertReturns
    },
  },
}))

const { addAlertNumber } = await import('./telegram-alert-numbers')
const args = { accountId: '00000000-0000-0000-0000-000000000001', userId: '00000000-0000-0000-0000-000000000002', name: 'JITHU L R', phone: '918590551176' }

describe('adding a number that is already linked', () => {
  it('the upsert only touches a number not linked yet', async () => {
    sql.length = 0
    insertReturns = [{ id: 'n1' }]
    await addAlertNumber(args)
    expect(sql.find((s) => /ON CONFLICT/i.test(s))).toMatch(/WHERE\s+telegram_alert_numbers\.verified_at IS NULL/i)
  })

  it('a linked number is left linked and reported as such', async () => {
    insertReturns = []
    const out = await addAlertNumber(args)
    expect(out).toMatchObject({ ok: true, alreadyLinked: true })
  })
})

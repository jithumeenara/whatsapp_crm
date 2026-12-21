import { describe, expect, it, vi } from 'vitest'

/**
 * Security review 2026-12-21: a customer message arriving while a contact
 * is being deleted for good can deadlock with the delete (Postgres 40P01),
 * and a contact with years of history can pass the 30-second transaction
 * limit (Prisma P2028). Both reached the owner as "Internal server error"
 * (AGENTS.md security rule 9: plain words). They should hear that the
 * contact was busy and can try again — nothing was deleted.
 */

const h = vi.hoisted(() => ({ error: null as unknown, audits: 0 }))

vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: () => Promise.resolve({ accountId: 'acc', userId: 'u1', role: 'owner' }),
  toErrorResponse: () => new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500 }),
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/audit', async (orig) => ({
  ...(await orig<object>()),
  audit: () => { h.audits++; return Promise.resolve() },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ id: 'k1' }) },
    $transaction: () => Promise.reject(h.error),
  },
}))

import { DELETE } from './route'

const delForGood = () => {
  const url = 'http://x/api/contacts/k1?permanent=1'
  return DELETE(
    Object.assign(new Request(url, { method: 'DELETE' }), { nextUrl: new URL(url) }) as never,
    { params: Promise.resolve({ id: 'k1' }) },
  )
}

describe('delete for good while the contact is busy', () => {
  const cases: Array<[string, unknown]> = [
    ['deadlock (40P01)', Object.assign(new Error('deadlock detected'), { code: 'P2010', meta: { code: '40P01' } })],
    ['write conflict (P2034)', Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' })],
    ['transaction timeout (P2028)', Object.assign(new Error('Transaction API error'), { code: 'P2028' })],
  ]
  for (const [name, err] of cases) {
    it(`${name}: 503 in plain words, no audit`, async () => {
      h.error = err; h.audits = 0
      const res = await delForGood()
      expect(res.status).toBe(503)
      expect(String((await res.json()).error)).toMatch(/try again/i)
      expect(h.audits).toBe(0)
    })
  }

  it('any other error still goes to the normal handler', async () => {
    h.error = new Error('something else')
    const res = await delForGood()
    expect(res.status).toBe(500)
  })
})

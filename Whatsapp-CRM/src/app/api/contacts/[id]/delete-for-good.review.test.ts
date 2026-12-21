import { describe, expect, it, vi } from 'vitest'

/**
 * Security review of "Delete for good" (2026-12-21): two deletes of the
 * same contact at once (or one right after another tab deleted it) both
 * answered 200 and both wrote "record.deleted" to the audit log, though
 * the second found nothing to delete. And the transaction kept Prisma's
 * 5-second default, which a contact with years of messages can exceed.
 */

const h = vi.hoisted(() => ({ audits: 0, txOptions: undefined as unknown }))

vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: () => Promise.resolve({ accountId: 'acc', userId: 'u1', role: 'owner' }),
  toErrorResponse: (err: unknown) => { throw err },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/audit', async (orig) => ({
  ...(await orig<object>()),
  audit: () => { h.audits++; return Promise.resolve() },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ id: 'k1' }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
      h.txOptions = options
      // Another request deleted it between the check and the lock.
      return fn({ $queryRaw: () => Promise.resolve([]) })
    },
  },
}))

import { DELETE } from './route'

describe('delete for good, when the contact is already gone', () => {
  it('answers 404 and writes no audit entry', async () => {
    const url = 'http://x/api/contacts/k1?permanent=1'
    const res = await DELETE(
      Object.assign(new Request(url, { method: 'DELETE' }), { nextUrl: new URL(url) }) as never,
      { params: Promise.resolve({ id: 'k1' }) },
    )
    expect(res.status).toBe(404)
    expect(h.audits).toBe(0)
  })

  it('gives the transaction longer than the 5-second default', () => {
    expect((h.txOptions as { timeout?: number } | undefined)?.timeout).toBeGreaterThanOrEqual(30_000)
  })
})

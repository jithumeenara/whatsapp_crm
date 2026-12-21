import { describe, expect, it, vi } from 'vitest'

/**
 * Owner, 2026-12-21: "Delete for good" is for archived contacts only, and
 * the server must refuse it too — not just the screen. A contact who
 * messaged back after being archived is active again (migration 146
 * trigger); deleting them for good from an old screen, another tab or a
 * direct request would erase a live customer's conversation.
 *
 * The check sits after the FOR UPDATE lock, so a message arriving at the
 * same moment cannot slip between the check and the delete.
 */

const h = vi.hoisted(() => ({ audits: 0, deletes: 0, archivedAt: null as Date | null }))

vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: () => Promise.resolve({ accountId: 'acc', userId: 'u1', role: 'owner' }),
  toErrorResponse: (err: unknown) => { throw err },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/audit', async (orig) => ({
  ...(await orig<object>()),
  audit: () => { h.audits++; return Promise.resolve() },
}))

const tx = {
  $queryRaw: () => Promise.resolve([{ id: 'k1', archived_at: h.archivedAt }]),
  flowRun: { updateMany: () => Promise.resolve({ count: 0 }), deleteMany: () => Promise.resolve({ count: 0 }) },
  broadcastRecipient: { deleteMany: () => Promise.resolve({ count: 0 }) },
  deal: { deleteMany: () => Promise.resolve({ count: 0 }) },
  task: { deleteMany: () => Promise.resolve({ count: 0 }) },
  followUp: { deleteMany: () => Promise.resolve({ count: 0 }) },
  lead: { findMany: () => Promise.resolve([]), deleteMany: () => Promise.resolve({ count: 0 }) },
  leadActivity: { deleteMany: () => Promise.resolve({ count: 0 }) },
  contact: { delete: () => { h.deletes++; return Promise.resolve({}) } },
}

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ id: 'k1' }) },
    $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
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

describe('delete for good needs an archived contact', () => {
  it('refuses an active contact with 409, deletes nothing, audits nothing', async () => {
    h.audits = 0; h.deletes = 0; h.archivedAt = null
    const res = await delForGood()
    expect(res.status).toBe(409)
    expect(h.deletes).toBe(0)
    expect(h.audits).toBe(0)
    const body = await res.json()
    expect(String(body.error)).toMatch(/archive/i)
  })

  it('deletes an archived contact', async () => {
    h.audits = 0; h.deletes = 0; h.archivedAt = new Date('2026-12-01T00:00:00Z')
    const res = await delForGood()
    expect(res.status).toBe(200)
    expect(h.deletes).toBe(1)
    expect(h.audits).toBe(1)
  })
})

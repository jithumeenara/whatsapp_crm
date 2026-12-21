import { describe, expect, it, vi } from 'vitest'

/**
 * Security review of "Delete for good" (2026-12-21): the warning counted
 * won leads but not won deals (their value leaves the pipeline), and not
 * the people saved on the number (contact_people cascade). It also could
 * not tell the dialog that an archived contact had come back by messaging
 * in (migration 146), so a stale Archived list could delete an active one.
 */

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: () => Promise.resolve({ accountId: 'acc', userId: 'u1', role: 'owner' }),
  toErrorResponse: (err: unknown) => { throw err },
}))

const where: unknown[] = []
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ id: 'k1', name: 'Ravi', phone: '91999', archived_at: null }) },
    conversation: { findMany: () => Promise.resolve([{ id: 'c1' }]) },
    lead: {
      findMany: () => Promise.resolve([{ id: 'l1' }]),
      count: () => Promise.resolve(1),
    },
    message: { count: () => Promise.resolve(40) },
    contactNote: { count: () => Promise.resolve(0) },
    followUp: { count: () => Promise.resolve(0) },
    task: { count: () => Promise.resolve(0) },
    deal: {
      count: (a: { where: unknown }) => {
        where.push(a.where)
        return Promise.resolve(JSON.stringify(a.where).includes('won') ? 2 : 3)
      },
    },
    contactPerson: { count: () => Promise.resolve(4) },
  },
}))

import { GET } from './route'

describe('what deleting a contact for good would remove', () => {
  it('says whether the contact is still archived, and counts won deals and the people on the number', async () => {
    const res = await GET({} as never, { params: Promise.resolve({ id: 'k1' }) })
    const body = await res.json()
    expect(body.archived).toBe(false)
    expect(body.deals).toBe(3)
    expect(body.won_deals).toBe(2)
    expect(body.people).toBe(4)
  })
})

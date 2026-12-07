import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Step 1c review S3: switching a member off must free their Telegram link.
 * A switched-off member never gets alerts (notifyMember checks the account),
 * but the row kept their Telegram account "taken", so the same Telegram could
 * not be linked by anybody else in that workspace, and a stale ex-member link
 * stayed in the table. The link is cleared in the account they LEFT.
 */
const h = vi.hoisted(() => ({ unlinked: [] as Array<[string, string]>, unlinkFails: false, invalidated: [] as string[] }))
vi.mock('./account', () => ({ forgetCachedProfile: () => {} }))
vi.mock('./session-invalidation', () => ({ invalidateAllSessions: (id: string) => { h.invalidated.push(id); return Promise.resolve() } }))
vi.mock('@/lib/files/legacy-access', () => ({ invalidateBusinessCount: () => {} }))
vi.mock('@/lib/notifications/member-telegram', () => ({
  unlinkMember: (accountId: string, userId: string) => {
    if (h.unlinkFails) return Promise.reject(new Error('db down'))
    h.unlinked.push([accountId, userId])
    return Promise.resolve(true)
  },
}))
const tx = {
  account: { create: () => Promise.resolve({ id: 'holding' }) },
  // Read twice in the real code path: first the account they are leaving.
  profile: { update: () => Promise.resolve({}), findUnique: () => Promise.resolve({ account_id: 'team-account' }) },
  user: { update: () => Promise.resolve({}) },
  apiKey: { updateMany: () => Promise.resolve({ count: 0 }) },
  adminChatMember: { updateMany: () => Promise.resolve({ count: 0 }) },
}
vi.mock('@/lib/db', () => ({ prisma: { $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } }))

import { deactivateMember } from './deactivate-member'

beforeEach(() => {
  h.unlinked = []
  h.unlinkFails = false
  h.invalidated = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('switching a member off frees their Telegram link', () => {
  it('clears the link in the account they left', async () => {
    await deactivateMember('u1', 'Anu')
    expect(h.unlinked).toEqual([['team-account', 'u1']])
  })

  it('a failure while clearing it does not undo the switch-off (sessions still end)', async () => {
    h.unlinkFails = true
    await expect(deactivateMember('u2', 'Binu')).resolves.toBeUndefined()
    expect(h.invalidated).toEqual(['u2'])
  })
})

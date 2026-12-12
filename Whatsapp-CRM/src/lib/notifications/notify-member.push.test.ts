/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from './testkit'

/**
 * Step 1c review (tests): a web push that fails does not break the alert. (The older test of that name
 * only breaks the link table; this one breaks the push itself, both ways a push can fail.)
 */
const h = vi.hoisted(() => ({ db: null as any, sent: 0, push: 'reject' as 'reject' | 'throw' }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/push', () => ({
  sendPushToUser: () => {
    if (h.push === 'throw') throw new Error('push library crashed')
    return Promise.reject(new Error('410 gone'))
  },
}))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve({ token: 'tok', username: 'acme_bot' }) }))
vi.mock('@/lib/telegram/api', () => {
  class TelegramApiError extends Error {
    constructor(message: string, readonly status: number) { super(message) }
  }
  return { TelegramApiError, tgCall: () => { h.sent += 1; return Promise.resolve({}) } }
})

import { notifyMember } from './notify-member'

const base = { accountId: ACC, userId: USER_A, kind: 'lead_assigned' as const, title: 'A lead was given to you', body: 'Anu is waiting' }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.db = makeFakeDb()
  h.sent = 0
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu', working_hours: null })
  h.db.links.rows.push({ id: 'l1', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '7', telegram_chat_id: '7', kinds: {}, quiet_outside_hours: false, last_error: null })
})

describe('a push that fails', () => {
  it.each(['reject', 'throw'] as const)('(%s) still stores the alert and sends it on Telegram, and says so', async (mode) => {
    h.push = mode
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'sent' })
    expect(h.db.notifications.rows).toHaveLength(1)
    expect(h.sent).toBe(1)
  })
})

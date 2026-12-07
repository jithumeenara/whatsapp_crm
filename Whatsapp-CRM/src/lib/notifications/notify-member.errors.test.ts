/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from './testkit'

/**
 * Step 1c review S5. These use the REAL Telegram client (src/lib/telegram/api.ts)
 * with only the network stubbed, because the bug lived in the seam: tgCall
 * rewrites Telegram's "chat not found" into plain words, so notifyMember's
 * check for the original words never matched and a person who never pressed
 * Start was told "Telegram did not accept the alert" instead of "press Start".
 * A busy Telegram (429) or a server error (5xx) is also not the member's fault:
 * it must not put a "needs attention" warning on their card.
 */
const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => Promise.resolve() }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve({ token: 'tok', username: 'acme_bot' }) }))

import { BLOCKED_MESSAGE, notifyMember } from './notify-member'

const link = () => ({
  id: 'l1', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '777', telegram_chat_id: '777', telegram_name: 'Anu',
  kinds: {}, quiet_outside_hours: false, last_error: null,
})
const input = { accountId: ACC, userId: USER_A, kind: 'lead_assigned' as const, title: 'A lead was given to you', body: 'Anu is waiting' }

function telegramSays(status: number, description: string, extra: Record<string, unknown> = {}) {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ok: false, error_code: status, description, ...extra }), { status }))
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.db = makeFakeDb()
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu', working_hours: null })
  h.db.links.rows.push(link())
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a failed Telegram send, with the real client', () => {
  it('"chat not found" (never pressed Start) says press Start again', async () => {
    telegramSays(400, 'Bad Request: chat not found')
    const r = await notifyMember(input)
    expect(r).toEqual({ stored: true, telegram: 'failed' })
    expect(h.db.links.rows[0].last_error).toBe(BLOCKED_MESSAGE)
  })

  it('a block (403) says press Start again', async () => {
    telegramSays(403, 'Forbidden: bot was blocked by the user')
    await notifyMember(input)
    expect(h.db.links.rows[0].last_error).toBe(BLOCKED_MESSAGE)
  })

  it('a busy Telegram (429) fails this alert but leaves no warning on the member card', async () => {
    telegramSays(429, 'Too Many Requests: retry after 5', { parameters: { retry_after: 5 } })
    const r = await notifyMember(input)
    expect(r).toEqual({ stored: true, telegram: 'failed' })
    expect(h.db.links.rows[0].last_error).toBeNull()
  })

  it('a Telegram server error (502) leaves no warning on the member card', async () => {
    telegramSays(502, 'Bad Gateway')
    const r = await notifyMember(input)
    expect(r.telegram).toBe('failed')
    expect(h.db.links.rows[0].last_error).toBeNull()
  })

  it('a timeout (nothing reached Telegram) leaves no warning on the member card', async () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    })
    const r = await notifyMember(input)
    expect(r.telegram).toBe('failed')
    expect(h.db.links.rows[0].last_error).toBeNull()
  })
})

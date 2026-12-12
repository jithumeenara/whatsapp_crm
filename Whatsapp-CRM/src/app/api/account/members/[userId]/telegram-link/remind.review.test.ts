/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, USER_B, makeFakeDb } from '@/lib/notifications/testkit'

/**
 * Step 1c review: the admin's "Remind" says what really happened.
 *  - a member whose link is broken (blocked bot) can be reminded to reconnect;
 *  - a second press the same day answers reason "duplicate"; a reminder that could not be stored answers "failed",
 *    so the screen no longer says "already reminded" for a failure.
 */
const h = vi.hoisted(() => ({ db: null as any, notified: [] as any[], result: { stored: true, telegram: 'not_linked' } as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: ACC, userId: USER_A, role: 'admin' }),
  toErrorResponse: (e: Error) => new Response(JSON.stringify({ error: e.message }), { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('@/lib/audit/zoned', () => ({ dayKey: () => '2026-12-07' }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response('slow', { status: 429 }) }))
vi.mock('@/lib/notifications/notify-member', () => ({ notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve(h.result) } }))

import { POST } from './remind/route'

const call = () => POST(new Request('http://x', { method: 'POST' }), { params: Promise.resolve({ userId: USER_B }) })

beforeEach(() => {
  h.db = makeFakeDb()
  h.notified = []
  h.result = { stored: true, telegram: 'not_linked' }
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'admin' }, { account_id: ACC, user_id: USER_B, account_role: 'agent' })
  h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
})

describe('remind', () => {
  it('a member whose bot link is broken can be reminded to reconnect', async () => {
    h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, verified_at: new Date(), telegram_user_id: '2', telegram_chat_id: '2', last_error: 'You blocked the bot' })
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, reminded: true })
    expect(h.notified).toHaveLength(1)
  })

  it('answers "duplicate" when the same reminder is already in their bell today', async () => {
    h.db.notifications.rows.push({ id: 'n1', account_id: ACC, user_id: USER_B, dedupe_key: 'link_reminder:2026-12-07', kind: 'system', title: 't' })
    const body = await (await call()).json()
    expect(body).toMatchObject({ ok: true, reminded: false, reason: 'duplicate' })
  })

  it('answers "failed" when nothing was stored and it was not a duplicate', async () => {
    h.result = { stored: false, telegram: 'skipped' }
    const body = await (await call()).json()
    expect(body).toMatchObject({ ok: true, reminded: false, reason: 'failed' })
  })
})

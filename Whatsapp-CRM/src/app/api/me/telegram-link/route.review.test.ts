/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from '@/lib/notifications/testkit'

/** Step 1c review: the card needs to know whether the member has working hours, to say if quiet hours can do anything. */
const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: ACC, userId: USER_A, role: 'agent' }),
  toErrorResponse: (e: Error) => new Response(JSON.stringify({ error: e.message }), { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: () => Promise.resolve(), auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response('slow', { status: 429 }) }))

import { GET } from './route'

const WEEK = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { mode: 'full', from: '09:00', to: '17:00' }]))

beforeEach(() => {
  h.db = makeFakeDb()
  h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
})

describe('GET /api/me/telegram-link', () => {
  it('has_working_hours is false when the member has none', async () => {
    h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', working_hours: null })
    expect((await (await GET()).json()).has_working_hours).toBe(false)
  })
  it('has_working_hours is true when the member has a valid week', async () => {
    h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', working_hours: { timezone: 'Asia/Kolkata', week: WEEK } })
    expect((await (await GET()).json()).has_working_hours).toBe(true)
  })
})

/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A, USER_B, makeFakeDb } from '@/lib/notifications/testkit'

/**
 * Admin side of member Telegram links: admins only, the member is looked up
 * inside the admin's own business, and a reminder reaches only that member.
 */
const h = vi.hoisted(() => ({ db: null as any, ctx: {} as any, audits: [] as any[], notified: [] as any[], stored: true }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (min: string) => {
    if (min === 'admin' && !['owner', 'admin'].includes(h.ctx.role)) throw new Error('forbidden')
    return h.ctx
  },
  toErrorResponse: (e: Error) => new Response(JSON.stringify({ error: e.message }), { status: e.message === 'forbidden' ? 403 : 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: (_c: any, e: any) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/audit/zoned', () => ({ dayKey: () => '2026-12-07' }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => new Response('slow', { status: 429 }) }))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve({ stored: h.stored, telegram: 'not_linked' }) },
}))

import { DELETE } from './route'
import { POST as REMIND } from './remind/route'

const req = (method: string) => new Request('http://x', { method })
const params = (userId: string) => ({ params: Promise.resolve({ userId }) })
const OTHER_ACC_USER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

beforeEach(() => {
  h.db = makeFakeDb()
  h.ctx = { accountId: ACC, userId: USER_A, role: 'admin' }
  h.audits = []
  h.notified = []
  h.stored = true
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'admin' }, { account_id: ACC, user_id: USER_B, account_role: 'agent' }, { account_id: ACC2, user_id: OTHER_ACC_USER, account_role: 'agent' })
  h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
  h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, verified_at: new Date(), telegram_user_id: '2', telegram_chat_id: '2', last_error: null })
  h.db.links.rows.push({ id: 'o', account_id: ACC2, user_id: OTHER_ACC_USER, verified_at: new Date(), telegram_user_id: '3', telegram_chat_id: '3', last_error: null })
})

describe('DELETE: an admin disconnects a member', () => {
  it('works for a member of my business and is audited', async () => {
    const res = await DELETE(req('DELETE'), params(USER_B))
    expect((await res.json()).removed).toBe(true)
    expect(h.db.links.rows.find((r: any) => r.id === 'b').verified_at).toBeNull()
    expect(h.audits[0]).toMatchObject({ action: 'member.telegram_unlinked', target: { id: USER_B } })
  })

  it('an agent cannot do it', async () => {
    h.ctx = { accountId: ACC, userId: USER_B, role: 'agent' }
    expect((await DELETE(req('DELETE'), params(USER_B))).status).toBe(403)
    expect(h.db.links.rows.find((r: any) => r.id === 'b').verified_at).toBeInstanceOf(Date)
  })

  it('a member of another business is a 404 and untouched', async () => {
    const res = await DELETE(req('DELETE'), params(OTHER_ACC_USER))
    expect(res.status).toBe(404)
    expect(h.db.links.rows.find((r: any) => r.id === 'o').verified_at).toBeInstanceOf(Date)
  })

  it('an id that is not a UUID is a 400', async () => {
    expect((await DELETE(req('DELETE'), params('1; drop'))).status).toBe(400)
  })
})

describe('POST remind', () => {
  beforeEach(() => {
    h.db.links.rows.find((r: any) => r.id === 'b').verified_at = null
  })

  it('sends one in-app alert to that member, once a business day', async () => {
    const res = await REMIND(req('POST'), params(USER_B))
    expect(await res.json()).toEqual({ ok: true, reminded: true })
    expect(h.notified[0]).toMatchObject({ accountId: ACC, userId: USER_B, kind: 'system', dedupeKey: 'link_reminder:2026-12-07', link: '/settings?tab=members' })
    expect(h.audits[0]).toMatchObject({ action: 'member.alert_reminded' })
    h.stored = false // the second press the same day is a duplicate
    expect(await (await REMIND(req('POST'), params(USER_B))).json()).toEqual({ ok: true, reminded: false })
  })

  it('an agent cannot remind anyone', async () => {
    h.ctx = { accountId: ACC, userId: USER_B, role: 'agent' }
    expect((await REMIND(req('POST'), params(USER_B))).status).toBe(403)
    expect(h.notified).toHaveLength(0)
  })

  it('cannot reach a member of another business', async () => {
    expect((await REMIND(req('POST'), params(OTHER_ACC_USER))).status).toBe(404)
    expect(h.notified).toHaveLength(0)
  })

  it('does nothing for a member who is already connected, or when there is no bot', async () => {
    h.db.links.rows.find((r: any) => r.id === 'b').verified_at = new Date()
    expect((await REMIND(req('POST'), params(USER_B))).status).toBe(409)
    h.db.links.rows.find((r: any) => r.id === 'b').verified_at = null
    h.db.bots.rows.length = 0
    expect((await REMIND(req('POST'), params(USER_B))).status).toBe(409)
    expect(h.notified).toHaveLength(0)
  })
})

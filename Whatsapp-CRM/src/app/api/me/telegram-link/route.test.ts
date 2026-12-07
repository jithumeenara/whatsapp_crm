/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, USER_B, makeFakeDb } from '@/lib/notifications/testkit'

/**
 * A member's OWN Telegram link: self only (the person comes from the session,
 * never the request), choices validated field by field, one-time code only in
 * the answer, and every change audited.
 */
const h = vi.hoisted(() => ({
  db: null as any,
  ctx: { accountId: '', userId: '', role: 'agent' } as any,
  audits: [] as any[],
  allow: true,
  notified: [] as any[],
  notifyStatus: 'sent' as string,
}))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => h.ctx,
  toErrorResponse: (e: Error) => new Response(JSON.stringify({ error: e.message }), { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: (_c: any, e: any) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: h.allow }),
  rateLimitResponse: () => new Response('slow down', { status: 429 }),
}))
vi.mock('@/lib/notifications/notify-member', () => ({
  notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve({ stored: true, telegram: h.notifyStatus }) },
}))

import { DELETE, GET, PATCH, POST } from './route'
import { POST as TEST } from './test/route'
import { hashCode } from '@/lib/notifications/member-telegram'

const json = (body: unknown, method = 'PATCH') => new Request('http://x/api/me/telegram-link', { method, body: JSON.stringify(body) })

beforeEach(() => {
  h.db = makeFakeDb()
  h.ctx = { accountId: ACC, userId: USER_A, role: 'agent' }
  h.audits = []
  h.allow = true
  h.notified = []
  h.notifyStatus = 'sent'
  h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
})

describe('GET', () => {
  it('shows my own state and whether a bot is connected', async () => {
    const res = await GET()
    const body = await res.json()
    expect(body).toMatchObject({ status: 'not_linked', bot_connected: true, quiet_outside_hours: false })
    expect(body.kinds.lead_assigned).toBe(true)
  })

  it("never shows another member's link", async () => {
    h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, verified_at: new Date(), telegram_name: 'Binu (@b)', telegram_chat_id: '9', last_error: null, kinds: { reminder: false } })
    const body = await (await GET()).json()
    expect(body.status).toBe('not_linked')
    expect(body.name).toBeNull()
    expect(body.kinds.reminder).toBe(true)
  })
})

describe('POST (start linking)', () => {
  it('makes a one-time link for the account bot; the database keeps only a hash', async () => {
    const res = await POST(json({}, 'POST'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.link).toMatch(/^https:\/\/t\.me\/acme_bot\?start=mb[A-Za-z0-9_-]{24}$/)
    expect(body.qr).toMatch(/^data:image\/png;base64,/)
    const code = body.link.split('start=mb')[1]
    expect(h.db.links.rows[0].code_hash).toBe(hashCode(code))
    expect(JSON.stringify(h.db.links.rows)).not.toContain(code)
    expect(h.audits[0]).toMatchObject({ action: 'member.telegram_link_started', target: { id: USER_A } })
  })

  it('says so plainly when the business has no Telegram bot', async () => {
    h.db.bots.rows.length = 0
    const res = await POST(json({}, 'POST'))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/hasn't connected a Telegram bot yet/)
    expect(h.db.links.rows).toHaveLength(0)
  })

  it('refuses while already connected, and is rate limited', async () => {
    h.db.links.rows.push({ id: 'a', account_id: ACC, user_id: USER_A, verified_at: new Date(), last_error: null })
    expect((await POST(json({}, 'POST'))).status).toBe(409)
    h.allow = false
    expect((await POST(json({}, 'POST'))).status).toBe(429)
  })

  it('only ever touches my own row', async () => {
    h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, verified_at: new Date(), last_error: null, telegram_user_id: '5' })
    await POST(json({}, 'POST'))
    expect(h.db.links.rows.find((r: any) => r.user_id === USER_B)).toMatchObject({ telegram_user_id: '5' })
  })
})

describe('PATCH (my choices)', () => {
  it('saves valid choices after validating each field, and audits the field names only', async () => {
    const res = await PATCH(json({ kinds: { reminder: false }, quiet_outside_hours: true }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.kinds.reminder).toBe(false)
    expect(body.quiet_outside_hours).toBe(true)
    expect(h.audits[0]).toMatchObject({ action: 'member.alerts_changed', meta: { fields: ['quiet_outside_hours', 'reminder'] } })
  })

  it.each([
    ['unknown top-level field', { role: 'owner' }],
    ['unknown alert kind', { kinds: { made_up: false } }],
    ['non-boolean value', { kinds: { reminder: 'no' } }],
    ['system switched off', { kinds: { system: false } }],
    ['kinds not an object', { kinds: [] }],
    ['quiet not boolean', { quiet_outside_hours: 'yes' }],
    ['nothing to save', {}],
  ])('refuses %s with a 400 and saves nothing', async (_n, body) => {
    const res = await PATCH(json(body))
    expect(res.status).toBe(400)
    expect(h.db.links.rows).toHaveLength(0)
  })

  it('refuses a body that is not JSON', async () => {
    const res = await PATCH(new Request('http://x', { method: 'PATCH', body: 'nope' }))
    expect(res.status).toBe(400)
  })

  it('cannot set anybody else’s choices: the target comes from the session', async () => {
    h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, kinds: {}, quiet_outside_hours: false })
    await PATCH(json({ kinds: { reminder: false }, user_id: USER_B }))
    expect(h.db.links.rows.find((r: any) => r.user_id === USER_B).kinds).toEqual({})
  })
})

describe('DELETE (disconnect)', () => {
  it('removes only my own link', async () => {
    h.db.links.rows.push({ id: 'a', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '1', telegram_chat_id: '1' })
    h.db.links.rows.push({ id: 'b', account_id: ACC, user_id: USER_B, verified_at: new Date(), telegram_user_id: '2', telegram_chat_id: '2' })
    const res = await DELETE(new Request('http://x', { method: 'DELETE' }))
    expect((await res.json()).removed).toBe(true)
    expect(h.db.links.rows.find((r: any) => r.user_id === USER_A).verified_at).toBeNull()
    expect(h.db.links.rows.find((r: any) => r.user_id === USER_B).verified_at).toBeInstanceOf(Date)
    expect(h.audits[0]).toMatchObject({ action: 'member.telegram_unlinked' })
  })
})

describe('POST test alert', () => {
  it('needs a connected Telegram first', async () => {
    const res = await TEST(json({}, 'POST'))
    expect(res.status).toBe(409)
    expect(h.notified).toHaveLength(0)
  })

  it('sends a system alert to myself only, and says sent only when Telegram took it', async () => {
    h.db.links.rows.push({ id: 'a', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_chat_id: '1', last_error: null })
    const ok = await TEST(json({}, 'POST'))
    expect(ok.status).toBe(200)
    expect(h.notified[0]).toMatchObject({ accountId: ACC, userId: USER_A, kind: 'system', urgent: true })
    h.notifyStatus = 'failed'
    h.db.links.rows[0].last_error = 'You blocked the bot — open Telegram and press Start again.'
    const bad = await TEST(json({}, 'POST'))
    expect(bad.status).toBe(502)
    expect((await bad.json()).error).toMatch(/blocked the bot/)
  })

  it('is rate limited', async () => {
    h.allow = false
    expect((await TEST(json({}, 'POST'))).status).toBe(429)
  })
})

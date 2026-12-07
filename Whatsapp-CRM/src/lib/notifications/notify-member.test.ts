/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A, USER_B, makeFakeDb } from './testkit'

const h = vi.hoisted(() => ({
  db: null as any,
  sent: [] as Array<{ method: string; body: Record<string, any> }>,
  pushes: [] as any[],
  telegramFails: null as null | { status: number; message: string },
  bot: true,
}))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/push', () => ({ sendPushToUser: (u: string, p: any) => { h.pushes.push({ u, ...p }); return Promise.resolve() } }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve(h.bot ? { token: 'tok', username: 'acme_bot' } : null) }))
vi.mock('@/lib/telegram/api', () => {
  class TelegramApiError extends Error {
    constructor(message: string, readonly status: number) { super(message) }
  }
  return {
    TelegramApiError,
    tgCall: (_t: string, method: string, body: Record<string, any>) => {
      if (h.telegramFails) return Promise.reject(new TelegramApiError(h.telegramFails.message, h.telegramFails.status))
      h.sent.push({ method, body })
      return Promise.resolve({})
    },
  }
})

import { BLOCKED_MESSAGE, notifyMember } from './notify-member'

const base = { accountId: ACC, userId: USER_A, kind: 'lead_assigned' as const, title: 'A lead was given to you', body: 'Anu is waiting', link: '/leads/1' }
const link = (over: Record<string, any> = {}) => ({
  id: 'l1', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '777', telegram_chat_id: '777', telegram_name: 'Anu',
  kinds: {}, quiet_outside_hours: false, last_error: null, ...over,
})

// A member working Monday–Friday 09:00–17:00 (Asia/Kolkata). 2026-12-07 is a Monday.
const HOURS = {
  timezone: 'Asia/Kolkata',
  week: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, d === 'sat' || d === 'sun' ? { mode: 'off', from: '09:00', to: '17:00' } : { mode: 'full', from: '09:00', to: '17:00' }])),
}
const IN_HOURS = new Date('2026-12-07T06:00:00Z') // 11:30 IST
const AFTER_HOURS = new Date('2026-12-07T16:00:00Z') // 21:30 IST

beforeEach(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://crm.example.com'
  h.db = makeFakeDb()
  h.sent = []
  h.pushes = []
  h.telegramFails = null
  h.bot = true
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu', working_hours: null })
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_B, account_role: 'agent', full_name: 'Binu', working_hours: null })
})

describe('notifyMember', () => {
  it('stores the alert, sends it to the member own Telegram with an Open button, and pushes', async () => {
    h.db.links.rows.push(link())
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'sent' })
    expect(h.db.notifications.rows).toHaveLength(1)
    expect(h.db.notifications.rows[0]).toMatchObject({ user_id: USER_A, account_id: ACC, link: '/leads/1', telegram_status: 'sent' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].body.chat_id).toBe('777')
    expect(h.sent[0].body.reply_markup.inline_keyboard[0][0]).toEqual({ text: 'Open', url: 'https://crm.example.com/leads/1' })
    expect(h.sent[0].body.text).toContain('A lead was given to you')
    expect(h.pushes).toHaveLength(1)
    expect(h.pushes[0]).toMatchObject({ u: USER_A, data: { url: '/leads/1' } })
  })

  it('not linked: stored for the bell, nothing on Telegram, status not_linked', async () => {
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'not_linked' })
    expect(h.sent).toHaveLength(0)
    expect(h.db.notifications.rows[0].telegram_status).toBe('not_linked')
    expect(h.pushes).toHaveLength(1) // push is separate from Telegram
  })

  it('a switched-off member (moved to a holding account) gets nothing, stored or sent', async () => {
    h.db.profiles.rows[0].account_id = '99999999-9999-4999-8999-999999999999'
    h.db.links.rows.push(link())
    expect(await notifyMember(base)).toEqual({ stored: false, telegram: 'skipped' })
    expect(h.db.notifications.rows).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
    expect(h.pushes).toHaveLength(0)
  })

  it("a member of another workspace is not reachable with this workspace's id", async () => {
    expect(await notifyMember({ ...base, accountId: ACC2 })).toEqual({ stored: false, telegram: 'skipped' })
    expect(h.db.notifications.rows).toHaveLength(0)
  })

  it('the same dedupeKey stores and sends once', async () => {
    h.db.links.rows.push(link())
    const first = await notifyMember({ ...base, dedupeKey: 'lead_assigned:1' })
    const second = await notifyMember({ ...base, dedupeKey: 'lead_assigned:1' })
    expect(first.stored).toBe(true)
    expect(second).toEqual({ stored: false, telegram: 'skipped' })
    expect(h.db.notifications.rows).toHaveLength(1)
    expect(h.sent).toHaveLength(1)
    expect(h.pushes).toHaveLength(1)
    // another member with the same key is a different alert
    h.db.links.rows.push(link({ id: 'l2', user_id: USER_B, telegram_user_id: '888', telegram_chat_id: '888' }))
    expect((await notifyMember({ ...base, userId: USER_B, dedupeKey: 'lead_assigned:1' })).stored).toBe(true)
  })

  it('no key means every call is a new alert', async () => {
    await notifyMember(base)
    await notifyMember(base)
    expect(h.db.notifications.rows).toHaveLength(2)
  })

  it('a kind switched off is still stored, but muted on Telegram and push', async () => {
    h.db.links.rows.push(link({ kinds: { lead_assigned: false } }))
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'muted' })
    expect(h.db.notifications.rows[0].telegram_status).toBe('muted')
    expect(h.sent).toHaveLength(0)
    expect(h.pushes).toHaveLength(0)
  })

  it('quiet hours hold a normal alert back outside the member working hours, but an urgent one goes', async () => {
    h.db.profiles.rows[0].working_hours = HOURS
    h.db.links.rows.push(link({ quiet_outside_hours: true }))
    const quiet = await notifyMember({ ...base, now: AFTER_HOURS })
    expect(quiet).toEqual({ stored: true, telegram: 'muted' })
    const urgent = await notifyMember({ ...base, kind: 'customer_wants_person', now: AFTER_HOURS })
    expect(urgent).toEqual({ stored: true, telegram: 'sent' })
    const inside = await notifyMember({ ...base, now: IN_HOURS })
    expect(inside).toEqual({ stored: true, telegram: 'sent' })
    expect(h.sent).toHaveLength(2)
  })

  it('quiet hours off means every hour is fine', async () => {
    h.db.profiles.rows[0].working_hours = HOURS
    h.db.links.rows.push(link({ quiet_outside_hours: false }))
    expect((await notifyMember({ ...base, now: AFTER_HOURS })).telegram).toBe('sent')
  })

  it('"system" messages cannot be muted by a kind switch', async () => {
    h.db.links.rows.push(link({ kinds: { system: false } }))
    expect((await notifyMember({ ...base, kind: 'system' })).telegram).toBe('sent')
  })

  it('a blocked bot (403) marks the alert failed and keeps a plain reason for the member', async () => {
    h.db.links.rows.push(link())
    h.telegramFails = { status: 403, message: 'Forbidden: bot was blocked by the user' }
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'failed' })
    expect(h.db.notifications.rows[0].telegram_status).toBe('failed')
    expect(h.db.links.rows[0].last_error).toBe(BLOCKED_MESSAGE)
    expect(h.db.links.rows[0].last_failed_at).toBeInstanceOf(Date)
  })

  it('any other Telegram failure is failed with a generic reason, never the raw error', async () => {
    h.db.links.rows.push(link())
    h.telegramFails = { status: 500, message: 'secret internal detail 12345' }
    await notifyMember(base)
    expect(h.db.links.rows[0].last_error).not.toContain('secret')
    expect(h.db.links.rows[0].last_error).toMatch(/did not accept/)
  })

  it('a later success clears an old error', async () => {
    h.db.links.rows.push(link({ last_error: BLOCKED_MESSAGE }))
    await notifyMember(base)
    expect(h.db.links.rows[0].last_error).toBeNull()
  })

  it('no Telegram bot connected: stored, status skipped', async () => {
    h.db.links.rows.push(link())
    h.bot = false
    expect(await notifyMember(base)).toEqual({ stored: true, telegram: 'skipped' })
  })

  it('phone numbers are shortened in everything stored or sent', async () => {
    h.db.links.rows.push(link())
    await notifyMember({ ...base, title: 'New lead +91 98470 12345', body: 'Call 9847012345', fields: [{ label: 'Phone', value: '919847012345' }] })
    const row = h.db.notifications.rows[0]
    expect(row.title).not.toMatch(/\d{6}/)
    expect(row.body).not.toMatch(/\d{6}/)
    expect(h.sent[0].body.text).not.toMatch(/\d{6}/)
    expect(h.sent[0].body.text).toContain('…2345')
  })

  it('a link that is not an app path is dropped, and the Telegram button needs an https app address', async () => {
    h.db.links.rows.push(link())
    await notifyMember({ ...base, link: 'https://evil.example/x' })
    expect(h.db.notifications.rows[0].link).toBeNull()
    expect(h.sent[0].body.reply_markup).toBeUndefined()
    process.env.NEXT_PUBLIC_APP_URL = 'http://crm.local'
    await notifyMember({ ...base, link: '/leads/2' })
    expect(h.sent[1].body.reply_markup).toBeUndefined()
    expect(h.db.notifications.rows[1].link).toBe('/leads/2')
  })

  it('text from a customer is escaped in the Telegram message', async () => {
    h.db.links.rows.push(link())
    await notifyMember({ ...base, body: '<b>hi</b> & bye' })
    expect(h.sent[0].body.text).toContain('&lt;b&gt;hi&lt;/b&gt; &amp; bye')
  })

  it('never throws: bad input and a broken database both give a quiet "skipped"', async () => {
    expect(await notifyMember({ ...base, title: '   ' })).toEqual({ stored: false, telegram: 'skipped' })
    expect(await notifyMember({ ...base, kind: 'nope' as any })).toEqual({ stored: false, telegram: 'skipped' })
    expect(await notifyMember({ ...base, userId: 'not-a-uuid' })).toEqual({ stored: false, telegram: 'skipped' })
    h.db.prisma.profile.findFirst = () => Promise.reject(new Error('db down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await notifyMember(base)).toEqual({ stored: false, telegram: 'skipped' })
    spy.mockRestore()
  })

  it('a push that fails does not break the alert', async () => {
    h.db.links.rows.push(link())
    // sendPushToUser is mocked to resolve; simulate an unmigrated link table too
    h.db.prisma.memberTelegramLink.findUnique = () => Promise.reject(new Error('relation does not exist'))
    const r = await notifyMember(base)
    expect(r).toEqual({ stored: true, telegram: 'not_linked' })
  })
})

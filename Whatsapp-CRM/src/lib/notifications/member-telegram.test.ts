/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A, USER_B, makeFakeDb } from './testkit'

/**
 * Linking a member's own Telegram. Login / who-sees-what rules:
 * a code is single use, expires, belongs to ONE workspace's bot, and one
 * Telegram account can belong to only one member.
 */
const h = vi.hoisted(() => ({ db: null as any, sent: [] as Array<{ method: string; body: Record<string, any> }>, audits: [] as any[] }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: (_t: string, method: string, body: Record<string, any>) => { h.sent.push({ method, body }); return Promise.resolve({}) },
}))
vi.mock('@/lib/audit', () => ({
  audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() },
  webhookCtx: () => ({}),
}))

import {
  botUsername, completeMemberLink, handleMemberLinkMessage, hashCode, isMemberStartPayload, myTelegramState, resetThrottleForTests,
  saveMemberPrefs, senderThrottled, startMemberLink, telegramBadges, telegramDisplayName, unlinkMember,
} from './member-telegram'

const bot = { token: 't', accountId: ACC }

beforeEach(() => {
  h.db = makeFakeDb()
  h.sent = []
  h.audits = []
  resetThrottleForTests()
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu Kumar' })
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_B, account_role: 'agent', full_name: 'Binu' })
  h.db.profiles.rows.push({ account_id: ACC2, user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', account_role: 'agent', full_name: 'Other' })
  h.db.companies.rows.push({ account_id: ACC, display_name: 'Acme Care' })
})

const codeOf = (payload: string) => payload.slice(2)

describe('payload shape', () => {
  it('is "mb" + 24 url-safe characters', () => {
    expect(isMemberStartPayload('mb' + 'a'.repeat(24))).toBe(true)
    expect(isMemberStartPayload('mb' + 'a'.repeat(23))).toBe(false)
    expect(isMemberStartPayload('al' + 'a'.repeat(24))).toBe(false)
    expect(isMemberStartPayload('mb' + 'a'.repeat(23) + '!')).toBe(false)
    expect(isMemberStartPayload(null)).toBe(false)
  })
  it('a Telegram name reads "Anu (@anu_k)"', () => {
    expect(telegramDisplayName({ firstName: 'Anu', username: 'anu_k' })).toBe('Anu (@anu_k)')
    expect(telegramDisplayName({ firstName: 'Anu', username: null })).toBe('Anu')
    expect(telegramDisplayName({ firstName: '', username: null })).toBe('Telegram user')
  })
})

describe('start a link', () => {
  it('stores only a hash of the code, valid 15 minutes', async () => {
    const now = new Date('2026-12-07T10:00:00Z')
    const r = await startMemberLink({ accountId: ACC, userId: USER_A, now })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.payload).toMatch(/^mb[A-Za-z0-9_-]{24}$/)
    expect(r.expiresAt.getTime() - now.getTime()).toBe(15 * 60_000)
    const row = h.db.links.rows[0]
    expect(row.code_hash).toBe(hashCode(codeOf(r.payload)))
    expect(JSON.stringify(row)).not.toContain(codeOf(r.payload))
  })

  it('a healthy link must be disconnected first; a broken one can be started again', async () => {
    h.db.links.rows.push({ id: 'l1', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '5', telegram_chat_id: '5', last_error: null })
    expect(await startMemberLink({ accountId: ACC, userId: USER_A })).toEqual({ ok: false, error: 'already_linked' })
    h.db.links.rows[0].last_error = 'You blocked the bot'
    const again = await startMemberLink({ accountId: ACC, userId: USER_A })
    expect(again.ok).toBe(true)
    expect(h.db.links.rows[0]).toMatchObject({ verified_at: null, telegram_user_id: null, last_error: null })
  })
})

describe('completing a link (the bot side)', () => {
  async function start(userId = USER_A) {
    const r = await startMemberLink({ accountId: ACC, userId })
    if (!r.ok) throw new Error('no code')
    return codeOf(r.payload)
  }
  const press = (code: string, over: Record<string, any> = {}) =>
    completeMemberLink({ accountId: ACC, code, telegramUserId: '777', chatId: '777', displayName: 'Anu (@anu_k)', ...over })

  it('links the member who made the code', async () => {
    const code = await start()
    const r = await press(code)
    expect(r).toEqual({ ok: true, userId: USER_A, firstName: 'Anu' })
    expect(h.db.links.rows[0]).toMatchObject({ telegram_user_id: '777', telegram_chat_id: '777', code_hash: null, last_error: null })
    expect(h.db.links.rows[0].verified_at).toBeInstanceOf(Date)
  })

  it('a code works once', async () => {
    const code = await start()
    expect((await press(code)).ok).toBe(true)
    expect(await press(code, { telegramUserId: '888', chatId: '888' })).toEqual({ ok: false, reason: 'invalid' })
    expect(h.db.links.rows[0].telegram_user_id).toBe('777')
  })

  it('an expired code, a wrong code and a code from another workspace all answer "invalid"', async () => {
    const code = await start()
    expect(await press(code, { now: new Date(Date.now() + 16 * 60_000) })).toEqual({ ok: false, reason: 'invalid' })
    expect(await press('x'.repeat(24))).toEqual({ ok: false, reason: 'invalid' })
    expect(await press(code, { accountId: ACC2 })).toEqual({ ok: false, reason: 'invalid' })
    expect(h.db.links.rows[0].verified_at).toBeNull()
  })

  it('a Telegram account already linked to another member of the workspace is refused', async () => {
    const a = await start(USER_A)
    expect((await press(a)).ok).toBe(true)
    const b = await start(USER_B)
    expect(await press(b)).toEqual({ ok: false, reason: 'taken' })
    const bRow = h.db.links.rows.find((r: any) => r.user_id === USER_B)
    expect(bRow.verified_at).toBeNull()
  })

  it('a member who has left the workspace cannot be linked', async () => {
    const code = await start()
    h.db.profiles.rows.splice(0, 1) // USER_A is gone from ACC (moved to a holding account)
    expect(await press(code)).toEqual({ ok: false, reason: 'not_member' })
  })
})

describe('what the bot says', () => {
  const ev = (payload: string, over: Record<string, any> = {}) => ({ chatId: '777', from: { id: '777', firstName: 'Anu', username: 'anu_k' }, startPayload: payload, ...over })

  it('a good code gets a friendly confirmation naming the business and the person, and is audited without ids', async () => {
    const r = await startMemberLink({ accountId: ACC, userId: USER_A })
    if (!r.ok) throw new Error('x')
    const out = await handleMemberLinkMessage(bot, ev(r.payload))
    expect(out).toEqual({ handled: true, reason: 'member_link' })
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].body.text).toBe("✅ Linked to Acme Care as Anu. You'll get your lead alerts here.")
    expect(h.audits[0]).toMatchObject({ action: 'member.telegram_linked', target: { type: 'member', id: USER_A } })
    expect(JSON.stringify(h.audits)).not.toContain('777')
  })

  it('a wrong or expired code gets one plain reply that says nothing about which', async () => {
    const out = await handleMemberLinkMessage(bot, ev('mb' + 'z'.repeat(24)))
    expect(out).toEqual({ handled: true, reason: 'member_link' })
    expect(h.sent[0].body.text).toMatch(/expired or was already used/)
  })

  it('anything that is not a member link is left alone (null: the webhook goes on as before)', async () => {
    expect(await handleMemberLinkMessage(bot, ev('al' + 'a'.repeat(24)))).toBeNull()
    expect(await handleMemberLinkMessage(bot, ev('d' + '0'.repeat(52)))).toBeNull()
    expect(await handleMemberLinkMessage(bot, ev(null as any))).toBeNull()
    expect(await handleMemberLinkMessage(bot, ev('mb' + 'a'.repeat(24), { businessConnectionId: 'bc1' }))).toBeNull()
    expect(h.sent).toHaveLength(0)
  })

  it('too many tries from one Telegram account are slowed down', async () => {
    for (let i = 0; i < 8; i++) expect(senderThrottled('k')).toBe(false)
    expect(senderThrottled('k')).toBe(true)
    resetThrottleForTests()
    for (let i = 0; i < 9; i++) await handleMemberLinkMessage(bot, ev('mb' + 'q'.repeat(24)))
    expect(h.sent[8].body.text).toMatch(/Too many tries/)
  })
})

describe("the member's own state, choices and the admin list", () => {
  it('state follows the link: not linked, waiting, linked', async () => {
    expect((await myTelegramState(ACC, USER_A)).status).toBe('not_linked')
    const r = await startMemberLink({ accountId: ACC, userId: USER_A })
    if (!r.ok) throw new Error('x')
    const waiting = await myTelegramState(ACC, USER_A)
    expect(waiting.status).toBe('waiting')
    expect(waiting.expires_at).not.toBeNull()
    await completeMemberLink({ accountId: ACC, code: codeOf(r.payload), telegramUserId: '5', chatId: '5', displayName: 'Anu' })
    const linked = await myTelegramState(ACC, USER_A)
    expect(linked).toMatchObject({ status: 'linked', name: 'Anu', expires_at: null })
  })

  it("one member's state never shows another's", async () => {
    const r = await startMemberLink({ accountId: ACC, userId: USER_A })
    if (!r.ok) throw new Error('x')
    expect((await myTelegramState(ACC, USER_B)).status).toBe('not_linked')
    expect((await myTelegramState(ACC2, USER_A)).status).toBe('not_linked')
  })

  it('choices are saved without linking, merged, and kept when unlinking', async () => {
    await saveMemberPrefs(ACC, USER_A, { kinds: { reminder: false }, quiet_outside_hours: true })
    await saveMemberPrefs(ACC, USER_A, { kinds: { lead_assigned: false } })
    const s = await myTelegramState(ACC, USER_A)
    expect(s.kinds.reminder).toBe(false)
    expect(s.kinds.lead_assigned).toBe(false)
    expect(s.quiet_outside_hours).toBe(true)
    expect(await unlinkMember(ACC, USER_A)).toBe(false) // nothing linked
    expect((await myTelegramState(ACC, USER_A)).kinds.reminder).toBe(false)
  })

  it('unlinking is account-scoped', async () => {
    const r = await startMemberLink({ accountId: ACC, userId: USER_A })
    if (!r.ok) throw new Error('x')
    await completeMemberLink({ accountId: ACC, code: codeOf(r.payload), telegramUserId: '5', chatId: '5', displayName: 'Anu' })
    expect(await unlinkMember(ACC2, USER_A)).toBe(false)
    expect((await myTelegramState(ACC, USER_A)).status).toBe('linked')
    expect(await unlinkMember(ACC, USER_A)).toBe(true)
    expect((await myTelegramState(ACC, USER_A)).status).toBe('not_linked')
  })

  it('the admin list holds only status words; a blocked-bot link counts as not linked', async () => {
    h.db.links.rows.push({ id: '1', account_id: ACC, user_id: USER_A, verified_at: new Date(), code_hash: null, code_expires_at: null, last_error: null, telegram_chat_id: '999' })
    h.db.links.rows.push({ id: '2', account_id: ACC, user_id: USER_B, verified_at: new Date(), code_hash: null, code_expires_at: null, last_error: 'You blocked the bot', telegram_chat_id: '998' })
    const badges = await telegramBadges(ACC)
    expect(badges.get(USER_A)).toBe('linked')
    expect(badges.get(USER_B)).toBe('not_linked')
    expect(JSON.stringify([...badges])).not.toMatch(/99[89]/)
    expect((await telegramBadges(ACC2)).size).toBe(0)
  })

  it('the bot username is only given for a connected bot', async () => {
    expect(await botUsername(ACC)).toBeNull()
    h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
    expect(await botUsername(ACC)).toBe('acme_bot')
    expect(await botUsername(ACC2)).toBeNull()
    h.db.bots.rows[0].status = 'disconnected'
    expect(await botUsername(ACC)).toBeNull()
  })
})

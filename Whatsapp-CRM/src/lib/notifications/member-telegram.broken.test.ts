/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, ACC2, USER_A, USER_B, makeFakeDb } from './testkit'

/**
 * Step 1c review A4: a blocked bot used to look "not connected" in the admin list, so the row offered
 * nothing useful. It is its own state, "broken" (connected, but alerts do not arrive): the row can offer
 * Disconnect and Remind (Reconnect). The older telegramBadges keeps its meaning (broken counts as not linked).
 */
const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/telegram/api', () => ({ tgCall: () => Promise.resolve({}) }))

import { memberTelegramBadges } from './member-telegram'

beforeEach(() => {
  h.db = makeFakeDb()
})

describe('memberTelegramBadges', () => {
  it('tells connected, waiting, broken and not connected apart, as words only', async () => {
    const now = new Date()
    h.db.links.rows.push(
      { id: '1', account_id: ACC, user_id: USER_A, verified_at: now, code_hash: null, code_expires_at: null, last_error: null, telegram_chat_id: '991' },
      { id: '2', account_id: ACC, user_id: USER_B, verified_at: now, code_hash: null, code_expires_at: null, last_error: 'You blocked the bot', telegram_chat_id: '992' },
      { id: '3', account_id: ACC, user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', verified_at: null, code_hash: 'h', code_expires_at: new Date(now.getTime() + 60_000), last_error: null },
    )
    const badges = await memberTelegramBadges(ACC)
    expect(badges.get(USER_A)).toBe('linked')
    expect(badges.get(USER_B)).toBe('broken')
    expect(badges.get('cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toBe('waiting')
    expect(JSON.stringify([...badges])).not.toMatch(/99[12]/)
    expect((await memberTelegramBadges(ACC2)).size).toBe(0)
  })
})

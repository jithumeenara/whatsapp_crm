/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, USER_B, makeFakeDb } from '@/lib/notifications/testkit'

/** The member list tells each member's Telegram status as one word, never an id. */
const h = vi.hoisted(() => ({ db: null as any, role: 'agent' }))
vi.mock('@/lib/db', () => ({
  get prisma() {
    const d = h.db
    return {
      ...d.prisma,
      profile: {
        findMany: async () => d.profiles.rows.map((r: any) => ({ ...r, email: `${r.user_id}@x.com`, avatar_url: null, restrict_to_assigned: false, handles_categories: [], page_access: null, created_at: new Date(), user: { last_seen_at: null, went_offline_at: null } })),
      },
      companyProfile: { findUnique: async () => ({ timezone: 'Asia/Kolkata' }) },
      memberTeam: { findMany: async () => [] },
    }
  },
}))
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: ACC, userId: USER_A, role: h.role }),
  toErrorResponse: () => new Response('x', { status: 500 }),
}))

import { GET } from './route'

beforeEach(() => {
  h.db = makeFakeDb()
  h.role = 'agent'
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu', working_hours: null }, { account_id: ACC, user_id: USER_B, account_role: 'agent', full_name: 'Binu', working_hours: null })
})

describe('GET /api/account/members', () => {
  it('an admin gets a telegram status word per member and whether a bot is connected', async () => {
    h.role = 'admin'
    h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
    h.db.links.rows.push({ id: '1', account_id: ACC, user_id: USER_A, verified_at: new Date(), code_hash: null, code_expires_at: null, last_error: null, telegram_user_id: '5551234', telegram_chat_id: '5551234', telegram_name: 'Anu (@anu_k)' })
    const body = await (await GET()).json()
    const by = Object.fromEntries(body.members.map((m: any) => [m.user_id, m.telegram]))
    expect(by).toEqual({ [USER_A]: 'linked', [USER_B]: 'not_linked' })
    expect(body.telegram_bot_connected).toBe(true)
  })

  it('anyone below admin gets no telegram status for other members', async () => {
    h.db.bots.rows.push({ account_id: ACC, username: 'acme_bot', status: 'connected' })
    h.db.links.rows.push({ id: '1', account_id: ACC, user_id: USER_B, verified_at: new Date(), code_hash: null, code_expires_at: null, last_error: null, telegram_user_id: '5551234', telegram_chat_id: '5551234', telegram_name: 'Binu' })
    for (const role of ['agent', 'supervisor']) {
      h.role = role
      const body = await (await GET()).json()
      expect(body.members.length).toBe(2)
      for (const m of body.members) expect(m, role).not.toHaveProperty('telegram')
      expect(body, role).not.toHaveProperty('telegram_bot_connected')
    }
  })

  it('never carries a Telegram id, chat id or name', async () => {
    h.role = 'admin'
    h.db.links.rows.push({ id: '1', account_id: ACC, user_id: USER_A, verified_at: new Date(), code_hash: 'hash', code_expires_at: null, last_error: null, telegram_user_id: '5551234', telegram_chat_id: '5559999', telegram_name: 'Anu (@anu_k)' })
    const raw = JSON.stringify(await (await GET()).json())
    for (const secret of ['5551234', '5559999', 'anu_k', 'hash']) expect(raw).not.toContain(secret)
  })

  it('without a bot, the flag is false', async () => {
    h.role = 'admin'
    expect((await (await GET()).json()).telegram_bot_connected).toBe(false)
  })
})

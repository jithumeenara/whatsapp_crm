/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from './testkit'

// Bug: Telegram refusing the "Open" button (400, button/url) cost the member
// the whole alert. It is sent once more without the button; a block or
// "chat not found" is not retried.
const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/push', () => ({ sendPushToUser: () => Promise.resolve() }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve({ token: 'tok', username: 'acme_bot' }) }))

import { notifyMember } from './notify-member'

const input = { accountId: ACC, userId: USER_A, kind: 'lead_assigned' as const, title: 'A lead was given to you', body: 'Anu is waiting', link: '/leads/1' }
let bodies: any[] = []

function telegram(first: { status: number; description: string }) {
  bodies = []
  vi.stubGlobal('fetch', async (_u: string, init: any) => {
    bodies.push(JSON.parse(init.body))
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ ok: false, error_code: first.status, description: first.description }), { status: first.status })
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
  })
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://crm.example.com'
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.db = makeFakeDb()
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu', working_hours: null })
  h.db.links.rows.push({
    id: 'l1', account_id: ACC, user_id: USER_A, verified_at: new Date(), telegram_user_id: '777', telegram_chat_id: '777', telegram_name: 'Anu',
    kinds: {}, quiet_outside_hours: false, last_error: null,
  })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('a refused Telegram button', () => {
  it('sends the alert again without the button and counts it as sent', async () => {
    telegram({ status: 400, description: 'Bad Request: inline keyboard button URL is invalid' })
    const r = await notifyMember(input)
    expect(r).toEqual({ stored: true, telegram: 'sent' })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].reply_markup).toBeDefined()
    expect(bodies[1].reply_markup).toBeUndefined()
  })

  it('does not retry a block or an unknown chat', async () => {
    telegram({ status: 403, description: 'Forbidden: bot was blocked by the user' })
    expect(await notifyMember(input)).toEqual({ stored: true, telegram: 'failed' })
    expect(bodies).toHaveLength(1)
    telegram({ status: 400, description: 'Bad Request: chat not found' })
    expect(await notifyMember({ ...input, dedupeKey: 'other' })).toEqual({ stored: true, telegram: 'failed' })
    expect(bodies).toHaveLength(1)
  })
})

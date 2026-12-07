/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A, makeFakeDb } from './testkit'

/**
 * Step 1c review S2: when a Telegram account gets linked to a member, that
 * member sees a note in their bell ("Telegram account Anu (@anu_k) was
 * connected - not you? Disconnect") and the audit line names the account, so
 * a link made by somebody else's hands cannot stay quiet. The note is stored
 * for the bell only: the new Telegram already got its own "Linked" reply.
 */
const h = vi.hoisted(() => ({ db: null as any, sent: [] as any[], audits: [] as any[], notified: [] as any[] }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: (_t: string, method: string, body: Record<string, any>) => { h.sent.push({ method, body }); return Promise.resolve({}) },
}))
vi.mock('@/lib/audit', () => ({
  audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() },
  webhookCtx: () => ({}),
}))
vi.mock('./notify-member', () => ({ notifyMember: (a: unknown) => { h.notified.push(a); return Promise.resolve({ stored: true, telegram: 'skipped' }) } }))

import { handleMemberLinkMessage, resetThrottleForTests, startMemberLink } from './member-telegram'

beforeEach(() => {
  h.db = makeFakeDb()
  h.sent = []
  h.audits = []
  h.notified = []
  resetThrottleForTests()
  h.db.profiles.rows.push({ account_id: ACC, user_id: USER_A, account_role: 'agent', full_name: 'Anu Kumar' })
})

const event = (payload: string) => ({ chatId: '777', from: { id: '777', firstName: 'Anu', username: 'anu_k' }, startPayload: payload })

describe('linking tells the member in their own bell', () => {
  it('stores a system alert naming the Telegram account, with a link to disconnect, and puts the name in the audit line', async () => {
    const started = await startMemberLink({ accountId: ACC, userId: USER_A })
    if (!started.ok) throw new Error('no code')
    const r = await handleMemberLinkMessage({ token: 't', accountId: ACC }, event(started.payload))
    expect(r).toEqual({ handled: true, reason: 'member_link' })
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]).toMatchObject({
      accountId: ACC, userId: USER_A, kind: 'system', link: '/settings?tab=members', skipTelegram: true,
    })
    expect(h.notified[0].title).toContain('Telegram account Anu (@anu_k) was connected')
    expect(h.notified[0].body).toMatch(/not you\?/i)
    expect(h.audits[0]).toMatchObject({ action: 'member.telegram_linked', meta: { telegram_name: 'Anu (@anu_k)' } })
  })

  it('a refused or wrong code stores nothing', async () => {
    await handleMemberLinkMessage({ token: 't', accountId: ACC }, event('mb' + 'x'.repeat(24)))
    expect(h.notified).toHaveLength(0)
  })
})

/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACC, USER_A } from './testkit'

/**
 * Step 1c review A3a: a person who is already on the owner's Telegram list
 * (alert numbers, or Admin Chat) must not get the same handover twice on
 * Telegram. They still get it in their bell. Everyone else is unchanged.
 */
const h = vi.hoisted(() => ({
  notified: [] as any[],
  link: null as any,
  numbers: [] as string[],
  alertsOn: true,
  chatEnabled: true,
  chosen: [] as string[],
  adminMember: null as any,
  role: 'agent' as string,
  lastWhere: undefined as any,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: { findFirst: async () => ({ contact_id: 'c1' }) },
    lead: { findFirst: async () => ({ id: 'l1', assigned_to: USER_A }) },
    memberTelegramLink: { findUnique: async () => h.link },
    adminChatSettings: { findUnique: async () => ({ enabled: h.chatEnabled }) },
    adminChatMember: { findFirst: async (a: any) => { h.lastWhere = a.where; return h.adminMember } },
    profile: { findFirst: async () => ({ account_role: h.role }) },
  },
}))
vi.mock('@/lib/ai/telegram-alert-numbers', () => ({ verifiedAlertChats: async () => h.numbers }))
vi.mock('@/lib/ai/telegram-alert-setting', () => ({ telegramAlertsOn: async () => h.alertsOn, telegramAlertMembers: async () => h.chosen }))
vi.mock('./notify-member', () => ({ notifyMember: (a: any) => { h.notified.push(a); return Promise.resolve({ stored: true, telegram: 'sent' }) } }))

import { notifyLeadOwnerOfHandover } from './member-handoff'

const CONV = '33333333-3333-4333-8333-333333333333'
const go = (ownerListTelegram = true) => notifyLeadOwnerOfHandover({ accountId: ACC, conversationId: CONV, who: 'Anu', reason: 'asked', ownerListTelegram } as any)

beforeEach(() => {
  h.notified = []
  h.link = { telegram_chat_id: '777', verified_at: new Date() }
  h.numbers = []
  h.alertsOn = true
  h.chatEnabled = true
  h.chosen = []
  h.adminMember = null
  h.role = 'agent'
  ;(h as any).lastWhere = null
})

describe('skipping the personal Telegram for a person the owner list already reaches', () => {
  it('their Telegram is one of the owner alert numbers: bell only', async () => {
    h.numbers = ['999', '777']
    await go()
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0].skipTelegram).toBe(true)
  })

  it('alert numbers exist but they are not one of them: only the numbers hear it, so the agent gets their own', async () => {
    h.numbers = ['999']
    h.adminMember = { id: 'm1' } // even an Admin Chat link does not count while numbers are set
    h.role = 'admin'
    await go()
    expect(h.notified[0].skipTelegram).toBeFalsy()
  })

  it('an admin with alerts on in Admin Chat: bell only', async () => {
    h.adminMember = { id: 'm1' }
    h.role = 'admin'
    await go()
    expect(h.notified[0].skipTelegram).toBe(true)
    expect(h.lastWhere).toMatchObject({ account_id: ACC, user_id: USER_A, channel: 'telegram', status: 'active', alerts_enabled: true })
  })

  it('an Admin Chat link whose person is no longer an admin does not count', async () => {
    h.adminMember = { id: 'm1' }
    h.role = 'agent'
    await go()
    expect(h.notified[0].skipTelegram).toBeFalsy()
  })

  it('"Alert staff on Telegram" off, or Admin Chat off: the owner list sends nothing, so the agent gets their own', async () => {
    h.numbers = ['777']
    h.alertsOn = false
    await go()
    h.numbers = []
    h.alertsOn = true
    h.adminMember = { id: 'm1' }
    h.role = 'admin'
    h.chatEnabled = false
    await go()
    expect(h.notified.map((n) => Boolean(n.skipTelegram))).toEqual([false, false])
  })

  it('the owner list will not message for this reason: the agent gets their own even if they are on it', async () => {
    h.numbers = ['777']
    await go(false)
    expect(h.notified[0].skipTelegram).toBeFalsy()
  })

  it('an ordinary agent (not on any list) is unchanged', async () => {
    await go()
    expect(h.notified[0].skipTelegram).toBeFalsy()
    expect(h.notified[0]).toMatchObject({ kind: 'customer_wants_person', urgent: true })
  })

  it('a lookup that fails sends the personal message (never less than before)', async () => {
    h.link = undefined
    ;(h as any).alertsOn = true
    h.numbers = ['777']
    await go()
    expect(h.notified[0].skipTelegram).toBeFalsy()
  })
})

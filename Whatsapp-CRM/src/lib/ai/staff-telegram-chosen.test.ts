import { beforeEach, describe, expect, it, vi } from 'vitest'

// Owner request: Telegram handover alerts went only to admins ticked in
// Admin Chat. Settings → AI can now choose the recipients from members
// linked on Telegram. Chosen = exactly those; none chosen = as before.

const h = vi.hoisted(() => ({
  chosen: [] as string[],
  where: [] as Array<Record<string, unknown>>,
  calls: [] as string[],
}))

const member = (id: string) => ({
  id, telegram_id: `tg${id}`, user_id: `u${id}`, scope: 'actions',
  valid_from: new Date('2026-11-01T00:00:00Z'), valid_until: new Date('2026-12-31T00:00:00Z'),
  allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], start_minute: 0, end_minute: 1440,
})

vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatSettings: { findUnique: async () => ({ enabled: true }) },
    adminChatMember: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        h.where.push(where)
        const ids = (where.id as { in?: string[] } | undefined)?.in
        return ids ? ids.map(member) : [member('m1')]
      },
    },
    profile: {
      findMany: async ({ where }: { where: { user_id: { in: string[] } } }) =>
        where.user_id.in.map((id) => ({ user_id: id, account_id: 'acc', account_role: 'admin' })),
    },
  },
}))
vi.mock('./telegram-alert-setting', () => ({ telegramAlertMembers: async () => h.chosen }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: async () => ({ token: 'T' }) }))
vi.mock('@/lib/telegram/format', () => ({ toTelegramHtml: (t: string) => t }))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: async (_t: string, _m: string, body: { chat_id: string }) => { h.calls.push(body.chat_id); return {} },
}))

import { sendTelegramStaffAlert } from './staff-telegram'

const ALERT = { who: 'Anu', phone: '919847012345', quote: 'fees?', reason: 'low confidence' }
const NOW = new Date('2026-11-21T04:30:00Z')

beforeEach(() => { h.chosen = []; h.where = []; h.calls = [] })

describe('chosen Telegram recipients', () => {
  it('without a choice, goes to admins with Alerts ticked (as before)', async () => {
    expect(await sendTelegramStaffAlert('acc', ALERT, NOW)).toBe(1)
    expect(h.where[0]).toMatchObject({ alerts_enabled: true })
    expect(h.calls).toEqual(['tgm1'])
  })

  it('with a choice, goes to exactly the chosen linked members', async () => {
    h.chosen = ['m2', 'm3']
    expect(await sendTelegramStaffAlert('acc', ALERT, NOW)).toBe(2)
    expect(h.where[0]).toMatchObject({ id: { in: ['m2', 'm3'] }, verified_at: { not: null }, status: 'active' })
    expect(h.where[0]).not.toHaveProperty('alerts_enabled')
    expect(h.calls).toEqual(['tgm2', 'tgm3'])
  })
})

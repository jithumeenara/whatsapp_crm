import { beforeEach, describe, expect, it, vi } from 'vitest'

const NOW = new Date('2026-12-07T06:30:00Z')
const h = vi.hoisted(() => ({ members: [] as Array<Record<string, unknown>>, profiles: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatMember: { findFirst: () => Promise.resolve(h.members[0] ?? null), findMany: () => Promise.resolve(h.members) },
    profile: { findMany: () => Promise.resolve(h.profiles) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))

import { findStaffMember } from './access'

const ACC = '11111111-1111-1111-1111-111111111111'
beforeEach(() => {
  h.members = [{
    id: 'm1', user_id: 'u1', channel: 'whatsapp', phone_normalized: '919847012345', telegram_id: null, status: 'active', scope: 'actions',
    valid_from: new Date('2026-01-01'), valid_until: new Date('2027-12-31'), allowed_days: [], start_minute: 0, end_minute: 1440,
    alerts_enabled: true, verified_at: null, last_inbound_at: null,
  }]
  h.profiles = [{ user_id: 'u1', account_id: ACC, account_role: 'owner', full_name: 'Jithul K' }]
})

// Review fix L3: a different number that only shares the last eight digits must not be the owner.
describe('WhatsApp answerers are matched on the whole number', () => {
  it('a number from another country with the same last 8 digits is not the member', async () => {
    expect(await findStaffMember(ACC, 'whatsapp', '449847012345', NOW)).toBeNull()
  })
  it('the real number still matches, with or without a plus or spaces', async () => {
    expect(await findStaffMember(ACC, 'whatsapp', '919847012345', NOW)).toMatchObject({ userId: 'u1' })
    expect(await findStaffMember(ACC, 'whatsapp', '+91 98470 12345', NOW)).toMatchObject({ userId: 'u1' })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Who may be sent an ask and who may answer one (access.ts). The database is
 * mocked; the point is the rules: account scope, reports scope, role, dates, hours.
 */
const NOW = new Date('2026-12-07T06:30:00Z') // 12:00 in Asia/Kolkata, a Monday

const h = vi.hoisted(() => ({
  members: [] as Array<Record<string, unknown>>,
  profiles: [] as Array<Record<string, unknown>>,
  memberWheres: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatMember: {
      findFirst: (a: { where: Record<string, unknown> }) => { h.memberWheres.push(a.where); return Promise.resolve(h.members[0] ?? null) },
      findMany: (a: { where: Record<string, unknown> }) => { h.memberWheres.push(a.where); return Promise.resolve(h.members) },
    },
    profile: { findMany: () => Promise.resolve(h.profiles) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))

import { findStaffMember, recipientMembers } from './access'

const ACC = '11111111-1111-1111-1111-111111111111'
const member = (over: Record<string, unknown> = {}) => ({
  id: 'm1', user_id: 'u1', channel: 'telegram', phone_normalized: null, telegram_id: '5123456789', status: 'active', scope: 'actions',
  valid_from: new Date('2026-01-01'), valid_until: new Date('2027-12-31'), allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
  start_minute: 0, end_minute: 1440, alerts_enabled: true, verified_at: new Date('2026-02-01'), last_inbound_at: null, ...over,
})
const profile = (over: Record<string, unknown> = {}) => ({ user_id: 'u1', account_id: ACC, account_role: 'owner', full_name: 'Jithul K', ...over })

beforeEach(() => {
  h.members = []
  h.profiles = []
  h.memberWheres = []
})

describe('who may answer', () => {
  it('a linked owner of this account, by first name', async () => {
    h.members = [member()]
    h.profiles = [profile()]
    const m = await findStaffMember(ACC, 'telegram', '5123456789', NOW)
    expect(m).toMatchObject({ userId: 'u1', firstName: 'Jithul', role: 'owner', recipientKey: '5123456789', channel: 'telegram' })
  })

  it('looks only inside the account it was asked about', async () => {
    h.members = []
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
    expect(h.memberWheres[0]).toMatchObject({ account_id: ACC, channel: 'telegram', status: 'active', telegram_id: '5123456789' })
  })

  it('a member whose profile moved to another account is not accepted', async () => {
    h.members = [member()]
    h.profiles = [profile({ account_id: '22222222-2222-2222-2222-222222222222' })]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
  })

  it('a reports-scope member cannot answer', async () => {
    h.members = [member({ scope: 'reports' })]
    h.profiles = [profile()]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
  })

  it('an agent or viewer cannot answer, a supervisor can', async () => {
    h.members = [member()]
    h.profiles = [profile({ account_role: 'agent' })]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
    h.profiles = [profile({ account_role: 'supervisor' })]
    expect((await findStaffMember(ACC, 'telegram', '5123456789', NOW))?.role).toBe('supervisor')
  })

  it('outside the access dates nobody answers', async () => {
    h.members = [member({ valid_until: new Date('2026-12-01') })]
    h.profiles = [profile()]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
    h.members = [member({ valid_from: new Date('2026-12-20') })]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
  })

  it('a Telegram id that is not a number never reaches the database', async () => {
    expect(await findStaffMember(ACC, 'telegram', "5' OR '1'='1", NOW)).toBeNull()
    expect(h.memberWheres).toHaveLength(0)
  })

  it('a WhatsApp member is matched by number and keyed by the normalized phone', async () => {
    h.members = [member({ channel: 'whatsapp', telegram_id: null, phone_normalized: '919847012345' })]
    h.profiles = [profile()]
    const m = await findStaffMember(ACC, 'whatsapp', '919847012345', NOW)
    expect(m).toMatchObject({ channel: 'whatsapp', recipientKey: '919847012345', address: '919847012345' })
    expect(await findStaffMember(ACC, 'whatsapp', '919000000000', NOW)).toBeNull()
    expect(await findStaffMember(ACC, 'whatsapp', '1234', NOW)).toBeNull()
  })
})

describe('who is sent an ask', () => {
  it('asks the query to leave out reports-scope members and people with alerts off', async () => {
    h.members = [member()]
    h.profiles = [profile()]
    await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: true, now: NOW })
    expect(h.memberWheres[0]).toMatchObject({ account_id: ACC, status: 'active', alerts_enabled: true, scope: { not: 'reports' } })
  })

  it('even a reports-scope row that slipped through is never an answerer, so no ask can be answered by it', async () => {
    h.members = [member({ scope: 'reports' })]
    h.profiles = [profile()]
    expect(await findStaffMember(ACC, 'telegram', '5123456789', NOW)).toBeNull()
  })

  it('owner level needs owner/admin; supervisor level takes a supervisor', async () => {
    h.members = [member({ user_id: 'u2', telegram_id: '2' })]
    h.profiles = [profile({ user_id: 'u2', account_role: 'supervisor' })]
    expect(await recipientMembers(ACC, [{ userId: 'u2', level: 'owner' }], { urgent: true, now: NOW })).toHaveLength(0)
    expect(await recipientMembers(ACC, [{ userId: 'u2', level: 'supervisor' }], { urgent: true, now: NOW })).toHaveLength(1)
  })

  it('skips an unverified Telegram link, an expired link and a user moved to another account', async () => {
    h.profiles = [profile()]
    h.members = [member({ verified_at: null })]
    expect(await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: true, now: NOW })).toHaveLength(0)
    h.members = [member({ valid_until: new Date('2026-12-01') })]
    expect(await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: true, now: NOW })).toHaveLength(0)
    h.members = [member()]
    h.profiles = [profile({ account_id: '22222222-2222-2222-2222-222222222222' })]
    expect(await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: true, now: NOW })).toHaveLength(0)
  })

  it('urgent asks ignore the allowed hours, others respect them', async () => {
    h.profiles = [profile()]
    h.members = [member({ start_minute: 18 * 60, end_minute: 20 * 60 })] // 12:00 is outside
    expect(await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: true, now: NOW })).toHaveLength(1)
    expect(await recipientMembers(ACC, [{ userId: 'u1', level: 'owner' }], { urgent: false, now: NOW })).toHaveLength(0)
  })

  it('nobody listed, nobody asked', async () => {
    expect(await recipientMembers(ACC, [], { urgent: true, now: NOW })).toEqual([])
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  members: [] as Array<Record<string, unknown>>,
  profiles: [] as Array<Record<string, unknown>>,
  sent: [] as string[],
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatMember: { findMany: () => Promise.resolve(h.members) },
    profile: { findMany: () => Promise.resolve(h.profiles) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai-agents/alerts', () => ({ alertLinks: () => ({ leadUrl: 'https://crm.example/leads/l1', chatUrl: null }) }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve({ token: 'tok' }) }))
vi.mock('@/lib/telegram/api', () => ({ tgCall: (_t: string, _m: string, body: { chat_id: string }) => { h.sent.push(body.chat_id); return Promise.resolve({}) } }))
vi.mock('@/lib/whatsapp/resolve-config', () => ({ resolveWhatsAppConfig: () => Promise.resolve({ phone_number_id: 'p', access_token: 'x' }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (x: string) => x }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTextMessage: (a: { to: string }) => { h.sent.push(a.to); return Promise.resolve({}) } }))

import { sendBriefToAgent } from './brief-send'

const ACC = '11111111-1111-1111-1111-111111111111'
const NOW = new Date('2026-12-07T06:30:00Z')
const member = (over: Record<string, unknown> = {}) => ({
  id: 'm1', user_id: 'u9', channel: 'telegram', telegram_id: '5123456789', phone_normalized: null, verified_at: new Date('2026-02-01'),
  scope: 'actions', status: 'active', valid_from: new Date('2026-01-01'), valid_until: new Date('2027-12-31'), last_inbound_at: null, ...over,
})
const run = () => sendBriefToAgent({ accountId: ACC, userId: 'u9', leadId: 'l1', conversationId: null, customerName: 'Anu', lines: ['Anu asked about fees'], now: NOW })

beforeEach(() => {
  h.sent = []
  h.profiles = [{ user_id: 'u9', account_id: ACC, account_role: 'agent', full_name: 'Ravi N' }]
  h.members = [member()]
})

// Review fix L4: the brief follows the same rules as every other Admin Chat message.
describe('the hand-over brief', () => {
  it('goes to a linked agent whose access is valid', async () => {
    await run()
    expect(h.sent).toEqual(['5123456789'])
  })
  it('is not sent to a member whose access dates have ended', async () => {
    h.members = [member({ valid_until: new Date('2026-12-01') })]
    await run()
    expect(h.sent).toEqual([])
  })
  it('is not sent to somebody who has been moved out of this workspace', async () => {
    h.profiles = [{ user_id: 'u9', account_id: '22222222-2222-2222-2222-222222222222', account_role: 'agent', full_name: 'Ravi N' }]
    await run()
    expect(h.sent).toEqual([])
  })
})

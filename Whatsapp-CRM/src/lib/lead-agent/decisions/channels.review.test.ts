/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAsk, DecisionOption } from './contract'

/**
 * Delivery on Telegram and WhatsApp (channels.ts). Network and database are
 * mocked; what is checked is what would be sent, to whom, and what is remembered.
 */
const ACC = '11111111-1111-1111-1111-111111111111'
const NOW = new Date()

const h = vi.hoisted(() => ({
  chatOn: true,
  tgAlerts: true,
  bot: { token: 'tg-token' } as null | { token: string },
  members: [] as Array<Record<string, unknown>>,
  staff: null as null | Record<string, unknown>,
  remembered: [] as Array<{ channel: string; recipientKey: string; messageId: string }>,
  tgSent: [] as Array<{ method: string; body: Record<string, any> }>,
  tgFail: false,
  edits: [] as Array<Record<string, unknown>>,
  waButtons: [] as Array<Record<string, any>>,
  waLists: [] as Array<Record<string, any>>,
  waTexts: [] as Array<Record<string, any>>,
  waFail: false,
  fallback: [] as Array<Record<string, any>>,
  recentMessages: [] as Array<unknown>,
  core: { rememberMessage: vi.fn() },
  recipientCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    adminChatSettings: { findUnique: () => Promise.resolve({ enabled: h.chatOn }) },
    aiConfig: { findUnique: () => Promise.resolve({ handoff_alert_template: null, handoff_alert_params: null }) },
    message: { findMany: () => Promise.resolve(h.recentMessages) },
  },
}))
vi.mock('./access', () => ({
  recipientMembers: (_a: string, recipients: unknown, opts: Record<string, unknown>) => { h.recipientCalls.push({ recipients, ...opts }); return Promise.resolve(opts.urgent ? h.members : h.members.filter((m) => !m.outsideHours)) },
  findStaffMember: () => Promise.resolve(h.staff),
}))
vi.mock('./lookup', () => ({
  rememberedMessages: () => Promise.resolve(h.remembered),
}))
vi.mock('@/lib/lead-agent/decisions/core', () => ({ core: h.core }))
vi.mock('@/lib/ai-agents/alerts', () => ({ alertLinks: () => ({ leadUrl: 'https://crm.example.com/leads/abc', chatUrl: null, settingsUrl: null }) }))
vi.mock('@/lib/ai/telegram-alert-setting', () => ({ telegramAlertsOn: () => Promise.resolve(h.tgAlerts) }))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: () => Promise.resolve(h.bot) }))
vi.mock('@/lib/telegram/api', () => ({
  tgCall: (_t: string, method: string, body: Record<string, any>) => {
    if (h.tgFail) return Promise.reject(new Error('Telegram: chat not found'))
    h.tgSent.push({ method, body })
    return Promise.resolve({ message_id: 900 + h.tgSent.length })
  },
  editMessageText: (_t: string, a: Record<string, unknown>) => { h.edits.push(a); return Promise.resolve(true) },
}))
vi.mock('@/lib/whatsapp/resolve-config', () => ({ resolveWhatsAppConfig: () => Promise.resolve({ id: 'cfg1', phone_number_id: 'pn1', access_token: 'enc' }) }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'wa-token' }))
vi.mock('@/lib/whatsapp/staff-alert', () => ({
  sendStaffAlert: (a: Record<string, any>) => { h.fallback.push(a); return Promise.resolve({ sent: 1, failed: [] }) },
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendInteractiveButtons: (a: Record<string, any>) => { if (h.waFail) return Promise.reject(new Error('(#131047) Re-engagement message to 919847012345')); h.waButtons.push(a); return Promise.resolve({ messageId: 'wamid.B1' }) },
  sendInteractiveList: (a: Record<string, any>) => { h.waLists.push(a); return Promise.resolve({ messageId: 'wamid.L1' }) },
  sendTextMessage: (a: Record<string, any>) => { h.waTexts.push(a); return Promise.resolve({ messageId: 'wamid.T1' }) },
}))

import { delivery } from './channels'

const opt = (key: string, label: string): DecisionOption => ({ key: key as DecisionOption['key'], label })
const OPTS = [opt('make_lead', 'Make it a lead'), opt('not_lead', 'Not a lead')]
const mk = (n: number, urgent: boolean): DecisionAsk => {
  const hex = n.toString(16).padStart(12, '0')
  return {
    decisionId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4b5e-9c3d-000000000001`, accountId: ACC, kind: 'make_lead', urgent, level: 'owner',
    headline: `Anu asked ${n}`, fields: [{ label: 'Lead', value: 'Anu' }], options: OPTS, leadId: 'abc', conversationId: null,
  }
}
const tgMember = (id: string, extra: Record<string, unknown> = {}) => ({ memberId: id, userId: `u${id}`, firstName: 'X', role: 'owner', channel: 'telegram', recipientKey: id, address: id, lastInboundAt: null, ...extra })

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'channels-review-secret'
  h.chatOn = true; h.tgAlerts = true; h.bot = { token: 'tg-token' }; h.remembered = []; h.tgSent = []; h.tgFail = false
  h.recipientCalls = []; h.core.rememberMessage.mockReset()
})

// Review fix (low): a group message that has one urgent question must not push the quiet ones through the team's off hours.
describe('hours are applied question by question', () => {
  it('a person outside their hours gets the urgent question only; others get both', async () => {
    h.members = [tgMember('5111111111'), tgMember('5222222222', { outsideHours: true })]
    const urgent = mk(1, true)
    const quiet = mk(2, false)
    await delivery.deliver({ accountId: ACC, asks: [urgent, quiet], recipients: [{ userId: 'u5111111111', level: 'owner' }, { userId: 'u5222222222', level: 'owner' }] })
    const remembered = h.core.rememberMessage.mock.calls.map((c) => `${c[0].recipientKey}:${c[0].decisionId === urgent.decisionId ? 'urgent' : 'quiet'}`).sort()
    expect(remembered).toEqual(['5111111111:quiet', '5111111111:urgent', '5222222222:urgent'])
  })
})

/* eslint-disable @typescript-eslint/no-explicit-any -- loose mock bodies in a test */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAsk, DecisionOption } from './contract'

/**
 * One bad ask must not stop delivery to the other members.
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
  recipientMembers: (_a: string, recipients: unknown, opts: Record<string, unknown>) => { h.recipientCalls.push({ recipients, ...opts }); return Promise.resolve(h.members) },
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


const r = vi.hoisted(() => ({ calls: 0 }))
vi.mock('./render', async () => {
  const actual = await vi.importActual<typeof import('./render')>('./render')
  return { ...actual, renderTelegram: (...a: Parameters<typeof actual.renderTelegram>) => { r.calls += 1; if (r.calls === 1) throw new Error('bad ask'); return actual.renderTelegram(...a) } }
})
import { delivery } from './channels'

const THREE: DecisionOption[] = [
  { key: 'make_lead', label: 'Make it a lead', recommended: true },
  { key: 'not_lead', label: 'Not a lead' },
  { key: 'write_reply', label: 'Write a reply' },
]
function ask(n: number, options = THREE, over: Partial<DecisionAsk> = {}): DecisionAsk {
  const hex = n.toString(16).padStart(12, '0')
  return {
    decisionId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4b5e-9c3d-000000000001`, accountId: ACC, kind: 'make_lead', urgent: false, level: 'owner',
    headline: `Anu asked about fees ${n}`, fields: [{ label: 'Lead', value: 'Anu' }], options, leadId: 'abc', conversationId: null, ...over,
  }
}
const tgMember = { memberId: 'm1', userId: 'u1', firstName: 'Jithul', role: 'owner', channel: 'telegram', recipientKey: '5123456789', address: '5123456789', lastInboundAt: null }
const waMember = (lastInboundAt: Date | null) => ({ memberId: 'm2', userId: 'u2', firstName: 'Anu', role: 'admin', channel: 'whatsapp', recipientKey: '919847012345', address: '919847012345', lastInboundAt })
const recipients = [{ userId: 'u1', level: 'owner' as const }]

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'channels-test-secret'
  Object.assign(h, { chatOn: true, tgAlerts: true, bot: { token: 'tg-token' }, members: [], staff: null, remembered: [], tgSent: [], tgFail: false, edits: [], waButtons: [], waLists: [], waTexts: [], waFail: false, fallback: [], recentMessages: [], recipientCalls: [] })
  h.core.rememberMessage.mockReset().mockResolvedValue(undefined)
})

const tg2 = { ...tgMember, memberId: 'm9', userId: 'u9', recipientKey: '5999999999', address: '5999999999' }

describe('one bad render', () => {
  it('does not stop delivery to the other members, and is logged', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    process.env.NEXTAUTH_SECRET = 'channels-test-secret'
    Object.assign(h, { chatOn: true, tgAlerts: true, bot: { token: 'tg-token' }, members: [tgMember, tg2], tgSent: [] })
    r.calls = 0
    const out = await delivery.deliver({ accountId: ACC, asks: [ask(1)], recipients: [{ userId: 'u1', level: 'owner' as const }] })
    expect(out.delivered).toBe(1)
    expect(h.tgSent).toHaveLength(1)
    expect(console.error).toHaveBeenCalled()
  })
})

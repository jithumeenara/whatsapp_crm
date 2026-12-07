import { beforeEach, describe, expect, it, vi } from 'vitest'

const ACC = '11111111-1111-1111-1111-111111111111'
const DECISION = '6f1c2a40-1111-4b5e-9c3d-000000000001'

const h = vi.hoisted(() => ({
  candidates: [] as Array<{ id: string; options: Array<{ key?: unknown }> }>,
  seen: new Set<string>(),
  core: { answer: vi.fn(), answerWithText: vi.fn(), mayAnswer: vi.fn(), rememberMessage: vi.fn(), findByMessage: vi.fn() },
}))
const member = { memberId: 'm1', userId: 'u1', firstName: 'Jithul', role: 'owner', channel: 'whatsapp' as const, recipientKey: '919847012345', address: '919847012345', lastInboundAt: null }

vi.mock('./access', () => ({ findStaffMember: () => Promise.resolve(member) }))
vi.mock('./lookup', () => ({ candidatesByRef: () => Promise.resolve(h.candidates) }))
vi.mock('./seen', () => ({ claimWhatsAppMessage: (_a: string, key: string) => { if (h.seen.has(key)) return Promise.resolve(false); h.seen.add(key); return Promise.resolve(true) } }))
vi.mock('@/lib/lead-agent/decisions/core', () => ({ core: h.core }))
vi.mock('@/lib/admin-chat/voice', () => ({ transcribeForAdmin: () => Promise.resolve(null) }))
vi.mock('./channels', () => ({ deliverToMember: () => Promise.resolve(true) }))

import { handleDecisionButton, handleWhatsAppStaffMessage } from './inbound'
import { FIXED_BASE, FIXED_OPTION_KEYS, signButton } from './tokens'

const send = vi.fn().mockResolvedValue(undefined)
const wa = () => ({ accountId: ACC, senderPhone: '919847012345', send, from: { phoneNumberId: 'p', accessToken: 't' } })

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'inbound-review-secret'
  h.seen.clear(); send.mockClear()
  h.candidates = [{ id: DECISION, options: [{ key: 'make_lead' }, { key: 'agent:u9' }] }]
  h.core.answer.mockReset().mockResolvedValue({ ok: true, message: 'Done.' })
  h.core.answerWithText.mockReset().mockResolvedValue({ ok: true, message: 'Send it?' })
  h.core.mayAnswer.mockReset().mockResolvedValue(true)
  h.core.findByMessage.mockReset().mockResolvedValue(DECISION)
})

describe('L1: an agent button follows the agent, not the position', () => {
  const token = () => signButton({ decisionId: DECISION, code: 1, recipientKey: '919847012345', optionKey: 'agent:u9' })
  it('still works while the stored list is unchanged', async () => {
    await handleDecisionButton({ accountId: ACC, channel: 'whatsapp', senderKey: '919847012345', payload: token() })
    expect(h.core.answer).toHaveBeenCalledWith(expect.objectContaining({ option: 'agent:u9' }))
  })
  it('is refused when the stored list changed and that place now holds somebody else', async () => {
    const payload = token()
    h.candidates = [{ id: DECISION, options: [{ key: 'make_lead' }, { key: 'agent:u7' }] }]
    const r = await handleDecisionButton({ accountId: ACC, channel: 'whatsapp', senderKey: '919847012345', payload })
    expect(h.core.answer).not.toHaveBeenCalled()
    expect(r.text).toMatch(/isn't (for you|valid|available)/)
  })
})

describe('L2: a WhatsApp message delivered twice is handled once', () => {
  const id = () => signButton({ decisionId: DECISION, code: FIXED_BASE + FIXED_OPTION_KEYS.indexOf('make_lead'), recipientKey: '919847012345' })
  it('a button tap sent twice by Meta answers once and replies once', async () => {
    const a = { ...wa(), buttonId: id(), messageKey: 'lad:wamid.1' }
    expect(await handleWhatsAppStaffMessage(a)).toBe(true)
    expect(await handleWhatsAppStaffMessage(a)).toBe(true)
    expect(h.core.answer).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
  })
  it('a typed reply delivered twice is taken once', async () => {
    const a = { ...wa(), text: 'The fee is 5000', repliedToMessageId: 'wamid.ASK', messageKey: 'lad:wamid.2' }
    await handleWhatsAppStaffMessage(a)
    await handleWhatsAppStaffMessage(a)
    expect(h.core.answerWithText).toHaveBeenCalledTimes(1)
  })
  it('a quote that is not about an ask is not claimed, so Admin Chat still sees it', async () => {
    h.core.findByMessage.mockResolvedValue(null)
    expect(await handleWhatsAppStaffMessage({ ...wa(), text: 'hello', repliedToMessageId: 'wamid.OTHER', messageKey: 'lad:wamid.3' })).toBe(false)
    expect(h.seen.size).toBe(0)
  })
})

describe('a Send button made for a typed reply tells the core which reply it was for', () => {
  it('passes the version, and the plain option, to the core', async () => {
    const code = FIXED_BASE + FIXED_OPTION_KEYS.indexOf('send_reply') + 2000
    const payload = signButton({ decisionId: DECISION, code, recipientKey: '919847012345' })
    await handleDecisionButton({ accountId: ACC, channel: 'whatsapp', senderKey: '919847012345', payload })
    expect(h.core.answer).toHaveBeenCalledWith(expect.objectContaining({ option: 'send_reply', pendingVersion: 2 }))
  })
})

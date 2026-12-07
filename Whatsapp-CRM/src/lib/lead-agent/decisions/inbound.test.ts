import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecisionAsk } from './contract'

/**
 * Answers coming back from Telegram / WhatsApp. The member lookup, the
 * decision lookup and the core are mocked; tokens are REAL, so a forged or
 * forwarded button really fails the signature check.
 */
const ACC = '11111111-1111-1111-1111-111111111111'
const DECISION = '6f1c2a40-1111-4b5e-9c3d-000000000001'

const h = vi.hoisted(() => ({
  member: null as null | { memberId: string; userId: string; firstName: string; role: string; channel: 'telegram' | 'whatsapp'; recipientKey: string; address: string; lastInboundAt: null },
  candidates: [] as Array<{ id: string; options: Array<{ key?: unknown }> }>,
  memberCalls: [] as unknown[][],
  core: {
    answer: vi.fn(),
    answerWithText: vi.fn(),
    mayAnswer: vi.fn(),
    rememberMessage: vi.fn(),
    findByMessage: vi.fn(),
  },
  heard: null as string | null,
  deliverNext: vi.fn(),
}))

vi.mock('./access', () => ({
  findStaffMember: (...args: unknown[]) => { h.memberCalls.push(args); return Promise.resolve(h.member) },
}))
vi.mock('./lookup', () => ({ candidatesByRef: () => Promise.resolve(h.candidates) }))
vi.mock('@/lib/lead-agent/decisions/core', () => ({ core: h.core }))
vi.mock('@/lib/admin-chat/voice', () => ({ transcribeForAdmin: () => Promise.resolve(h.heard) }))
vi.mock('./channels', () => ({ deliverToMember: (...a: unknown[]) => h.deliverNext(...a) }))

import { handleDecisionButton, handleDecisionReply, handleWhatsAppStaffMessage, SAY } from './inbound'
import { FIXED_BASE, FIXED_OPTION_KEYS, parseButton, signButton } from './tokens'

const code = (key: (typeof FIXED_OPTION_KEYS)[number]) => FIXED_BASE + FIXED_OPTION_KEYS.indexOf(key)
const owner = (key = '5123456789', channel: 'telegram' | 'whatsapp' = 'telegram') => ({
  memberId: 'm1', userId: 'u1', firstName: 'Jithul', role: 'owner', channel, recipientKey: key, address: key, lastInboundAt: null as null,
})
const press = (key = '5123456789', c = code('make_lead')) => signButton({ decisionId: DECISION, code: c, recipientKey: key })

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'inbound-test-secret'
  h.member = owner()
  h.candidates = [{ id: DECISION, options: [{ key: 'make_lead' }, { key: 'agent:u9' }] }]
  h.memberCalls = []
  h.heard = null
  h.core.answer.mockResolvedValue({ ok: true, message: 'Made a lead.' })
  h.core.answerWithText.mockResolvedValue({ ok: true, message: 'Send this to the customer?' })
  h.core.mayAnswer.mockResolvedValue(true)
  h.core.findByMessage.mockResolvedValue(DECISION)
})

describe('a button press', () => {
  it('a valid press from the person it was sent to reaches the core with the right option and actor', async () => {
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })
    expect(r.text).toBe('Made a lead.')
    expect(h.core.answer).toHaveBeenCalledWith({ accountId: ACC, decisionId: DECISION, option: 'make_lead', actor: { userId: 'u1', firstName: 'Jithul', via: 'telegram' } })
    // the member is looked up inside THIS account only
    expect(h.memberCalls[0].slice(0, 3)).toEqual([ACC, 'telegram', '5123456789'])
  })

  it('a non-member gets "This button isn\'t for you" and nothing is looked up or changed', async () => {
    h.member = null
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '999999999', payload: press() })
    expect(r.text).toBe("This button isn't for you.")
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a member of another account is not found in this one', async () => {
    h.member = null // findStaffMember is scoped by the account the bot / number belongs to
    const r = await handleDecisionButton({ accountId: '22222222-2222-2222-2222-222222222222', channel: 'telegram', senderKey: '5123456789', payload: press() })
    expect(r.text).toBe(SAY.notForYou)
    expect(h.memberCalls[0][0]).toBe('22222222-2222-2222-2222-222222222222')
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a forged signature is rejected', async () => {
    const p = press()
    const sig = p.slice(-10)
    const forged = `${p.slice(0, -10)}${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`
    expect((await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: forged })).text).toBe(SAY.notForYou)
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a changed option with the old signature is rejected', async () => {
    const parts = parseButton(press())!
    const tampered = `lad:${parts.ref}:${code('not_lead')}:${parts.sig}`
    expect((await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: tampered })).text).toBe(SAY.notForYou)
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a forwarded button pressed by another member is rejected', async () => {
    const forMe = press('5123456789')
    h.member = owner('5000000002') // somebody else, who is a real member
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5000000002', payload: forMe })
    expect(r.text).toBe("This button isn't for you.")
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a payload that is not the exact shape is "not valid" and costs no lookup', async () => {
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: 'lad:zzz' })
    expect(r.text).toBe(SAY.invalid)
    expect(h.memberCalls).toHaveLength(0)
  })

  it('a decision that is gone says so', async () => {
    h.candidates = []
    expect((await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })).text).toBe(SAY.gone)
  })

  it('agent picks resolve from the stored options, and only to agent keys', async () => {
    await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press('5123456789', 1) })
    expect(h.core.answer).toHaveBeenCalledWith(expect.objectContaining({ option: 'agent:u9' }))
    h.core.answer.mockClear()
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press('5123456789', 0) })
    expect(r.text).toBe(SAY.badOption) // index 0 is "make_lead": never read as an agent
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('the core\'s refusal is shown as its own message, not an error', async () => {
    h.core.answer.mockResolvedValue({ ok: false, code: 'already_decided', message: 'Already decided by Anu.' })
    expect((await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })).text).toBe('Already decided by Anu.')
  })

  it('a core that throws shows a plain sentence, never the error', async () => {
    h.core.answer.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'))
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })
    expect(r.text).toBe(SAY.failed)
    expect(JSON.stringify(r)).not.toMatch(/ECONNREFUSED|hunter2/)
  })

  it('a follow-up ask (Send / Edit) is passed on, with the old buttons to be cleared', async () => {
    const next = { decisionId: DECISION } as DecisionAsk
    h.core.answer.mockResolvedValue({ ok: true, message: 'Here is what I will send.', next })
    const r = await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })
    expect(r).toMatchObject({ next, clearButtons: true })
  })

  it('a supervisor needs the core\'s say-so; an admin does not', async () => {
    h.member = { ...owner(), role: 'supervisor' }
    h.core.mayAnswer.mockResolvedValue(false)
    expect((await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })).text).toBe(SAY.notForYou)
    expect(h.core.answer).not.toHaveBeenCalled()
    h.member = { ...owner(), role: 'admin' }
    await handleDecisionButton({ accountId: ACC, channel: 'telegram', senderKey: '5123456789', payload: press() })
    expect(h.core.answer).toHaveBeenCalledTimes(1)
  })
})

describe('a typed or voice reply to an ask', () => {
  const base = { accountId: ACC, channel: 'telegram' as const, senderKey: '5123456789', repliedToMessageId: '77' }

  it('a text reply to a remembered ask goes to the core, which will ask Send / Edit', async () => {
    const r = await handleDecisionReply({ ...base, text: '  The fee is 5000.  ' })
    expect(r).toMatchObject({ handled: true, text: 'Send this to the customer?' })
    expect(h.core.findByMessage).toHaveBeenCalledWith({ accountId: ACC, channel: 'telegram', recipientKey: '5123456789', messageId: '77' })
    expect(h.core.answerWithText).toHaveBeenCalledWith({ accountId: ACC, decisionId: DECISION, text: 'The fee is 5000.', actor: { userId: 'u1', firstName: 'Jithul', via: 'telegram' } })
  })

  it('a reply to anything else is not ours: it falls through', async () => {
    h.core.findByMessage.mockResolvedValue(null)
    expect(await handleDecisionReply({ ...base, text: 'hello' })).toEqual({ handled: false })
    expect(h.core.answerWithText).not.toHaveBeenCalled()
  })

  it('a reply from a stranger falls through without asking the core anything', async () => {
    h.member = null
    expect(await handleDecisionReply({ ...base, text: 'hello' })).toEqual({ handled: false })
    expect(h.core.findByMessage).not.toHaveBeenCalled()
  })

  it('a voice note is heard first', async () => {
    h.heard = 'The fee is five thousand'
    const audio = vi.fn().mockResolvedValue({ buffer: Buffer.from('x'), mimeType: 'audio/ogg' })
    const r = await handleDecisionReply({ ...base, text: '', audio })
    expect(r.handled).toBe(true)
    expect(h.core.answerWithText).toHaveBeenCalledWith(expect.objectContaining({ text: 'The fee is five thousand' }))
  })

  it('a voice note that cannot be heard asks for text and changes nothing', async () => {
    h.heard = null
    const r = await handleDecisionReply({ ...base, text: '', audio: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/ogg' }) })
    expect(r).toMatchObject({ handled: true, text: SAY.noAudio })
    expect(h.core.answerWithText).not.toHaveBeenCalled()
  })

  it('a voice note is not downloaded for someone whose reply is not to an ask', async () => {
    h.core.findByMessage.mockResolvedValue(null)
    const audio = vi.fn()
    expect(await handleDecisionReply({ ...base, text: '', audio })).toEqual({ handled: false })
    expect(audio).not.toHaveBeenCalled()
  })

  it('a reply over 1000 characters is refused politely', async () => {
    const r = await handleDecisionReply({ ...base, text: 'x'.repeat(1001) })
    expect(r).toMatchObject({ handled: true, text: SAY.tooLong })
    expect(h.core.answerWithText).not.toHaveBeenCalled()
  })

  it('never throws: a failing core hands the message on', async () => {
    h.core.findByMessage.mockRejectedValue(new Error('db down'))
    expect(await handleDecisionReply({ ...base, text: 'hello' })).toEqual({ handled: false })
  })
})

describe('WhatsApp staff messages', () => {
  const send = vi.fn().mockResolvedValue(undefined)
  const from = { phoneNumberId: 'pn1', accessToken: 'tok' }
  const wa = () => ({ accountId: ACC, senderPhone: '919847012345', send, from })

  beforeEach(() => {
    h.member = owner('919847012345', 'whatsapp')
    send.mockClear()
    h.deliverNext.mockClear()
  })

  it('a message that is neither a lad: button nor a quote is not ours', async () => {
    expect(await handleWhatsAppStaffMessage({ ...wa(), text: 'hi' })).toBe(false)
    expect(await handleWhatsAppStaffMessage({ ...wa(), buttonId: 'opt_1' })).toBe(false) // an ordinary customer button id
    expect(h.memberCalls).toHaveLength(0)
    expect(send).not.toHaveBeenCalled()
  })

  it('a staff button tap is answered on the same number', async () => {
    const id = signButton({ decisionId: DECISION, code: code('make_lead'), recipientKey: '919847012345' })
    expect(await handleWhatsAppStaffMessage({ ...wa(), buttonId: id })).toBe(true)
    expect(send).toHaveBeenCalledWith('Made a lead.')
    expect(h.core.answer).toHaveBeenCalledWith(expect.objectContaining({ option: 'make_lead', actor: expect.objectContaining({ via: 'whatsapp' }) }))
  })

  it('a forged list row is answered with a refusal and changes nothing', async () => {
    const id = signButton({ decisionId: DECISION, code: code('make_lead'), recipientKey: '919000000009' })
    expect(await handleWhatsAppStaffMessage({ ...wa(), buttonId: id })).toBe(true)
    expect(send).toHaveBeenCalledWith("This button isn't for you.")
    expect(h.core.answer).not.toHaveBeenCalled()
  })

  it('a text quoting a remembered ask is the answer; the follow-up ask goes to that number', async () => {
    const next = { decisionId: DECISION } as DecisionAsk
    h.core.answerWithText.mockResolvedValue({ ok: true, message: 'Send it?', next })
    expect(await handleWhatsAppStaffMessage({ ...wa(), text: 'Fee is 5000', repliedToMessageId: 'wamid.ASK' })).toBe(true)
    expect(h.core.findByMessage).toHaveBeenCalledWith({ accountId: ACC, channel: 'whatsapp', recipientKey: '919847012345', messageId: 'wamid.ASK' })
    expect(h.deliverNext).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACC, channel: 'whatsapp', senderKey: '919847012345', from, ask: next }))
  })

  it('a text quoting something else falls through to Admin Chat and the customer path', async () => {
    h.core.findByMessage.mockResolvedValue(null)
    expect(await handleWhatsAppStaffMessage({ ...wa(), text: 'Fee is 5000', repliedToMessageId: 'wamid.OTHER' })).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('a quoting customer who is not staff falls through', async () => {
    h.member = null
    expect(await handleWhatsAppStaffMessage({ ...wa(), text: 'thanks', repliedToMessageId: 'wamid.X' })).toBe(false)
  })
})

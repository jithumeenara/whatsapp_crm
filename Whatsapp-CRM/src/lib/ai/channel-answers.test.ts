import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan, part 1 (2026-12-13): "Shall I connect you to our
 * team?" and "When should we call you back?" were only ever answered on
 * WhatsApp — the webhook there caught the tap or the typed yes/no. On
 * Instagram, Messenger, Telegram and the website the answer fell through to
 * the chatbot and the assistant, and nobody was connected. One catcher now
 * runs on every channel, in WhatsApp's order: call-back time, then the
 * handover yes/no, then the photo yes/no.
 */
const h = vi.hoisted(() => ({
  callback: false,
  consent: false,
  registration: false,
  image: false,
  calls: [] as string[],
}))

vi.mock('@/lib/agents/ask-callback', () => ({
  recordCallbackChoice: async (a: { buttonId: string }) => {
    h.calls.push(`callback:${a.buttonId}`)
    return h.callback
  },
}))
vi.mock('./handover-consent', async (orig) => ({
  ...(await orig<typeof import('./handover-consent')>()),
  answerConsent: async (a: { answer: string }) => {
    h.calls.push(`consent:${a.answer}`)
    return h.consent
  },
}))
vi.mock('./registration-draft', () => ({
  handleRegistrationReply: async (a: { text: string | null; interactiveReplyId: string | null }) => {
    h.calls.push(`registration:${a.interactiveReplyId ?? a.text}`)
    return h.registration
  },
}))
vi.mock('./channel-image', () => ({
  answerImageOnChannel: async () => {
    h.calls.push('image')
    return h.image
  },
}))
vi.mock('@/lib/flows/meta-send', () => ({}))

const { answerOnChannel } = await import('./channel-answers')
const { consentButtonId } = await import('./handover-consent')
const who = { accountId: 'acc', userId: 'u', conversationId: 'conv', contactId: 'c' }

beforeEach(() => {
  h.callback = false
  h.consent = false
  h.registration = false
  h.image = false
  h.calls.length = 0
})

describe('answerOnChannel', () => {
  it('a tapped call-back time is recorded', async () => {
    h.callback = true
    expect(await answerOnChannel({ ...who, replyId: 'cb_1765600000000_f1', text: null })).toBe('callback')
  })

  it('a tapped "yes, connect me" answers the handover question', async () => {
    h.consent = true
    expect(await answerOnChannel({ ...who, replyId: consentButtonId('yes', Date.now() - 1000), text: null })).toBe('consent')
    expect(h.calls).toContain('consent:yes')
  })

  it('a typed "no" answers the handover question when one is waiting', async () => {
    h.consent = true
    expect(await answerOnChannel({ ...who, replyId: null, text: 'no' })).toBe('consent')
    expect(h.calls).toContain('consent:no')
  })

  it('a yes with no handover question waiting goes on to the photo question', async () => {
    h.image = true
    expect(await answerOnChannel({ ...who, replyId: null, text: 'yes' })).toBe('image')
    expect(h.calls).toEqual(['consent:yes', 'registration:yes', 'image'])
  })

  it('an ordinary message is not an answer to anything', async () => {
    expect(await answerOnChannel({ ...who, replyId: null, text: 'what are the fees?' })).toBeNull()
    expect(h.calls).toEqual(['registration:what are the fees?', 'image'])
  })
})

describe('a registration from a photo continues on every channel', () => {
  it('a detail typed for a photo registration under way is taken by it', async () => {
    h.registration = true
    expect(await answerOnChannel({ ...who, replyId: null, text: 'Anu Mathew' })).toBe('registration')
  })

  it('a photo is never an answer to the registration question', async () => {
    h.registration = true
    expect(await answerOnChannel({ ...who, replyId: null, text: 'this is the back side', isMedia: true })).toBeNull()
    expect(h.calls.some((c) => c.startsWith('registration'))).toBe(false)
  })
})

describe('asking first is not WhatsApp only', () => {
  it('every customer channel can be asked "shall I connect you?"', async () => {
    const { asksFirstOn } = await import('./handover-consent')
    for (const ch of ['whatsapp', 'instagram', 'facebook', 'telegram', 'website']) expect(asksFirstOn(ch)).toBe(true)
    expect(asksFirstOn('email')).toBe(false)
  })
})

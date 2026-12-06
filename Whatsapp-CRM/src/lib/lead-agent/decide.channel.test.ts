import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Staff Approve sends on the chat the draft was written for, and re-checks that chat's rules. */
const h = vi.hoisted(() => ({
  action: null as Record<string, unknown> | null,
  forced: [] as unknown[],
  chat: { conversationId: 'c1' } as Record<string, unknown>,
  facts: {} as Record<string, unknown>,
  send: vi.fn(async () => {}),
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    leadAgentAction: {
      findFirst: () => Promise.resolve(h.action),
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 1 }) },
    },
    lead: { findFirst: () => Promise.resolve({ id: 'l1', account_id: 'acc', assigned_to: 'me', user_id: 'x', contact_id: 'ct1' }) },
    conversation: { findFirst: () => Promise.resolve(null) },
  },
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('./store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist', dailyCap: 50, template: null, templateLanguage: null }) }))
vi.mock('./deps', () => ({
  LEAD_SELECT: {},
  gatherFacts: (_l: unknown, _a: unknown, _n: unknown, _t: unknown, forced: unknown) => { h.forced.push(forced); return Promise.resolve({ facts: {}, chat: h.chat }) },
  buildDeps: () => Promise.resolve({
    sendFacts: () => Promise.resolve(h.facts),
    send: h.send,
    timeline: () => Promise.resolve(),
  }),
}))

import { approveDraft } from './decide'

const agent = { userId: 'me', role: 'agent' as const }
const draft = (payload: Record<string, unknown>) => {
  h.action = { id: 'a1', account_id: 'acc', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'quiet', payload }
}
const open = { windowOpen: true, optInStatus: 'opted_in', doNotDisturb: false }
const fails = async (status: number, message: RegExp) => {
  const err = await approveDraft('acc', 'a1', agent).catch((e) => e)
  expect(err.status).toBe(status)
  expect(err.message).toMatch(message)
  expect(h.send).not.toHaveBeenCalled()
  expect(h.updates.at(-1)?.data.status).toBe('draft') // reverted, can be approved later
}

beforeEach(() => {
  h.forced = []; h.chat = { conversationId: 'c1' }; h.facts = { ...open }; h.send.mockClear(); h.updates = []
  draft({ text: 'Hi Anu', channel: 'whatsapp', conversation_id: 'c1' })
})

describe('it sends on the chat the draft was written for', () => {
  it('reads the conversation and channel recorded in the draft, not the currently newest chat', async () => {
    draft({ text: 'Hi', channel: 'instagram', conversation_id: 'ig1' })
    h.chat = { conversationId: 'ig1' }; h.facts = { ...open, channel: 'instagram' }
    await approveDraft('acc', 'a1', agent)
    expect(h.forced[0]).toMatchObject({ conversationId: 'ig1', channel: 'instagram' })
    expect(h.send).toHaveBeenCalledWith('text', 'Hi')
  })
  it('an older draft with no channel is a WhatsApp draft', async () => {
    draft({ text: 'Hi' })
    await approveDraft('acc', 'a1', agent)
    expect(h.forced[0]).toMatchObject({ channel: 'whatsapp' })
  })
  it('that chat is gone (or is not this customer\'s): refused with a plain reason, nothing sent', async () => {
    h.chat = { conversationId: null }
    await fails(409, /chat .*no longer|not .*found|gone/i)
  })
})

describe('the same rules the agent applies by itself, for a human Approve too', () => {
  it('do-not-disturb: refused', async () => {
    h.facts = { ...open, doNotDisturb: true }
    await fails(409, /do.not.disturb/i)
  })
  it('Telegram: the customer must have written in that chat', async () => {
    draft({ text: 'Hi', channel: 'telegram', conversation_id: 'tg1' })
    h.facts = { ...open, channel: 'telegram', customerStarted: false }
    await fails(409, /Telegram/)
  })
  it('website chat: the visitor must have written first', async () => {
    draft({ text: 'Hi', channel: 'website', conversation_id: 'wb1' })
    h.facts = { ...open, channel: 'website', customerStarted: false }
    await fails(409, /website/i)
  })
  it('email: never a cold email into an outbound-only thread', async () => {
    draft({ text: 'Hi', channel: 'email', conversation_id: 'em1' })
    h.facts = { ...open, channel: 'email', customerStarted: false, hasEmail: true }
    await fails(409, /email/i)
  })
  it('email: a contact with no email address is refused with that reason', async () => {
    draft({ text: 'Hi', channel: 'email', conversation_id: 'em1' })
    h.facts = { ...open, channel: 'email', customerStarted: true, hasEmail: false }
    await fails(409, /no email address/i)
  })
  it('email: written by the customer and an address on file goes out', async () => {
    draft({ text: 'Hi', channel: 'email', conversation_id: 'em1' })
    h.facts = { ...open, channel: 'email', customerStarted: true, hasEmail: true }
    await approveDraft('acc', 'a1', agent)
    expect(h.send).toHaveBeenCalledWith('text', 'Hi')
  })
  it('a template draft on any channel but WhatsApp is refused (templates are WhatsApp only)', async () => {
    draft({ text: 'Hi Anu', kind: 'template', template: 'follow_up', channel: 'instagram', conversation_id: 'ig1' })
    h.chat = { conversationId: 'ig1' }; h.facts = { ...open, channel: 'instagram', windowOpen: false }
    await fails(409, /WhatsApp/)
  })
})

describe('the 24-hour message names the channel', () => {
  it('Instagram: Meta allows no message now, no template talk', async () => {
    draft({ text: 'Hi', channel: 'instagram', conversation_id: 'ig1' })
    h.facts = { ...open, channel: 'instagram', windowOpen: false }
    await fails(409, /More than 24 hours since the customer wrote on Instagram — Meta allows no message now\. Reply when they write again\./)
  })
  it('Messenger: the same, with its own name', async () => {
    draft({ text: 'Hi', channel: 'facebook', conversation_id: 'fb1' })
    h.facts = { ...open, channel: 'facebook', windowOpen: false }
    await fails(409, /wrote on Messenger — Meta allows no message now/)
  })
  it('WhatsApp keeps the approved-template wording', async () => {
    h.facts = { ...open, channel: 'whatsapp', windowOpen: false }
    await fails(409, /approved template/)
  })
})

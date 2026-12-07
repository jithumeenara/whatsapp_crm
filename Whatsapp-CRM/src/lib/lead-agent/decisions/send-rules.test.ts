import { describe, expect, it } from 'vitest'
import { textSendBlock } from './send-rules'

const ok = { channel: 'whatsapp' as const, customerStarted: true, optInStatus: 'opted_in', doNotDisturb: false, windowOpen: true }

describe('may a text go to the customer on this chat', () => {
  it('open window, opted in: yes', () => expect(textSendBlock(ok)).toBeNull())
  it('opt-out and do-not-disturb stop it, even inside the window', () => {
    expect(textSendBlock({ ...ok, optInStatus: 'opted_out' })?.code).toBe('opted_out')
    expect(textSendBlock({ ...ok, doNotDisturb: true })?.code).toBe('dnd')
  })
  it('Telegram, website and email only when the customer started the chat', () => {
    for (const channel of ['telegram', 'website', 'email'] as const) expect(textSendBlock({ ...ok, channel, customerStarted: false, hasEmail: true })?.code).toBe('customer_not_started')
    expect(textSendBlock({ ...ok, channel: 'telegram', windowOpen: true })).toBeNull()
  })
  it('email needs an address', () => expect(textSendBlock({ ...ok, channel: 'email', hasEmail: false })?.code).toBe('no_email'))
  it('outside 24 hours: nothing (Instagram and Messenger say why)', () => {
    expect(textSendBlock({ ...ok, windowOpen: false })?.code).toBe('outside_window')
    expect(textSendBlock({ ...ok, channel: 'instagram', windowOpen: false })?.reason).toContain('Instagram')
  })
})

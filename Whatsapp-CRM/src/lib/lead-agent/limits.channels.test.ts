import { describe, expect, it } from 'vitest'
import { checkAutoSend, type SendFacts } from './limits'

/** Channel rules for what the agent may send by itself. Every older limit still applies (limits.test.ts). */
const ok: SendFacts = {
  mode: 'autopilot', optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'follow_up', leadLost: false, leadWon: false,
  inWorkingHours: true, windowOpen: true, kind: 'text', hasApprovedTemplate: false, lastSender: 'agent',
  humanActiveRecently: false, customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0,
  sentTodayInWorkspace: 0, dailyCap: 50,
}
const code = (p: Partial<SendFacts>) => {
  const v = checkAutoSend({ ...ok, ...p })
  return v.allow ? 'allow' : v.code
}

describe('channel rules', () => {
  it('no channel given means WhatsApp, exactly as before', () => {
    expect(code({ windowOpen: false, kind: 'text' })).toBe('needs_template')
    expect(code({ windowOpen: false, kind: 'template', hasApprovedTemplate: true })).toBe('allow')
  })

  it('Instagram and Messenger: inside 24 hours a text is allowed', () => {
    expect(code({ channel: 'instagram', windowOpen: true })).toBe('allow')
    expect(code({ channel: 'facebook', windowOpen: true })).toBe('allow')
  })

  it('Instagram and Messenger: outside 24 hours nothing is sent, and the reason is not "send a template"', () => {
    expect(code({ channel: 'instagram', windowOpen: false })).toBe('outside_window')
    expect(code({ channel: 'facebook', windowOpen: false })).toBe('outside_window')
    const v = checkAutoSend({ ...ok, channel: 'instagram', windowOpen: false })
    expect(!v.allow && v.reason).toMatch(/24/)
    expect(!v.allow && v.reason).not.toMatch(/template/i)
  })

  it('templates exist only on WhatsApp', () => {
    for (const channel of ['instagram', 'facebook', 'telegram', 'website', 'email'] as const) {
      expect(code({ channel, kind: 'template', hasApprovedTemplate: true, customerStarted: true }), channel).toBe('template_whatsapp_only')
    }
  })

  it('Telegram and website: only when the customer started the chat', () => {
    expect(code({ channel: 'telegram', customerStarted: true })).toBe('allow')
    expect(code({ channel: 'website', customerStarted: true })).toBe('allow')
    expect(code({ channel: 'telegram', customerStarted: false })).toBe('customer_not_started')
    expect(code({ channel: 'website' })).toBe('customer_not_started')
  })

  it('email: allowed as plain text, but only in a conversation the customer wrote in (never a cold email)', () => {
    expect(code({ channel: 'email', customerStarted: true })).toBe('allow')
    expect(code({ channel: 'email', customerStarted: false })).toBe('customer_not_started')
    expect(code({ channel: 'email' })).toBe('customer_not_started')
  })

  it('email: a contact with no email address cannot be written to (no_email), even if the customer wrote', () => {
    expect(code({ channel: 'email', customerStarted: true, hasEmail: false })).toBe('no_email')
    expect(code({ channel: 'email', customerStarted: true, hasEmail: true })).toBe('allow')
    // The flag means nothing on other channels.
    expect(code({ channel: 'telegram', customerStarted: true, hasEmail: false })).toBe('allow')
  })

  it('every older hard limit still applies on every channel', () => {
    for (const channel of ['instagram', 'telegram', 'email'] as const) {
      const base = { channel, customerStarted: true }
      expect(code({ ...base, optInStatus: 'opted_out' }), channel).toBe('opted_out')
      expect(code({ ...base, doNotDisturb: true }), channel).toBe('dnd')
      expect(code({ ...base, inWorkingHours: false }), channel).toBe('outside_hours')
      expect(code({ ...base, lastSender: 'customer' }), channel).toBe('customer_replied')
      expect(code({ ...base, humanActiveRecently: true }), channel).toBe('human_active')
      expect(code({ ...base, sentToLeadLast24h: 1 }), channel).toBe('lead_daily')
      expect(code({ ...base, sentTodayInWorkspace: 50 }), channel).toBe('daily_cap')
    }
  })
})

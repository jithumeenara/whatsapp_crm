import { describe, expect, it } from 'vitest'
import { checkAutoSend, type SendFacts } from './limits'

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

describe('autopilot hard limits', () => {
  it('allows a clean case', () => expect(code({})).toBe('allow'))
  it('never outside autopilot', () => {
    for (const mode of ['off', 'suggest', 'assist'] as const) expect(code({ mode })).toBe('mode')
  })
  it('never to an opted-out contact', () => expect(code({ optInStatus: 'opted_out' })).toBe('opted_out'))
  it('never to do-not-disturb', () => expect(code({ doNotDisturb: true })).toBe('dnd'))
  it('never to a won, lost or closed lead', () => {
    expect(code({ leadStatus: 'closed' })).toBe('closed')
    expect(code({ leadLost: true })).toBe('closed')
    expect(code({ leadWon: true })).toBe('closed')
  })
  it('stops when the customer replied, or wrote last', () => {
    expect(code({ customerRepliedSinceAuto: true })).toBe('customer_replied')
    expect(code({ lastSender: 'customer' })).toBe('customer_replied')
  })
  it('stops when a person has taken over', () => expect(code({ humanActiveRecently: true })).toBe('human_active'))
  it('only in working hours', () => expect(code({ inWorkingHours: false })).toBe('outside_hours'))
  it('max one per lead per 24h', () => expect(code({ sentToLeadLast24h: 1, sentToLeadLast7d: 1 })).toBe('lead_daily'))
  it('max three per lead per 7 days', () => {
    expect(code({ sentToLeadLast7d: 2 })).toBe('allow')
    expect(code({ sentToLeadLast7d: 3 })).toBe('lead_weekly')
  })
  it('workspace daily cap', () => {
    expect(code({ sentTodayInWorkspace: 49 })).toBe('allow')
    expect(code({ sentTodayInWorkspace: 50 })).toBe('daily_cap')
    expect(code({ dailyCap: 0 })).toBe('daily_cap')
  })
  it('outside 24h only a template; a template needs approval', () => {
    expect(code({ windowOpen: false, kind: 'text' })).toBe('needs_template')
    expect(code({ windowOpen: false, kind: 'template', hasApprovedTemplate: false })).toBe('no_template')
    expect(code({ windowOpen: false, kind: 'template', hasApprovedTemplate: true })).toBe('allow')
  })
})

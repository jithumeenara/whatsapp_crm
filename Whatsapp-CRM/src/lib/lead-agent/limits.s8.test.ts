import { describe, expect, it } from 'vitest'
import { checkAutoSend, followUpGuardFacts, type SendFacts } from './limits'

// S8 (conversation-intelligence plan, with Lead AI): follow-ups stop for a
// customer who said no, for a number Meta says opted out of marketing or
// cannot receive messages, pause a day after Meta's marketing limit, and
// outside 24 hours send at most two templates, three days apart.

const ok: SendFacts = {
  mode: 'autopilot', optInStatus: 'opted_in', doNotDisturb: false, leadStatus: 'follow_up', leadLost: false, leadWon: false,
  inWorkingHours: true, windowOpen: true, kind: 'text', hasApprovedTemplate: false, lastSender: 'agent',
  humanActiveRecently: false, customerRepliedSinceAuto: false, sentToLeadLast24h: 0, sentToLeadLast7d: 0,
  sentTodayInWorkspace: 0, dailyCap: 50,
}
const template: Partial<SendFacts> = { kind: 'template', windowOpen: false, hasApprovedTemplate: true }
const code = (p: Partial<SendFacts>) => {
  const v = checkAutoSend({ ...ok, ...p })
  return v.allow ? 'allow' : v.code
}

describe('S8 follow-up stops', () => {
  it('never to a customer the AI read as not interested', () => {
    expect(code({ notInterested: true })).toBe('not_interested')
  })

  it("never when Meta says they opted out of marketing or can't receive messages", () => {
    expect(code({ metaStop: 'opted_out_marketing' })).toBe('meta_opted_out')
    expect(code({ metaStop: 'unreachable' })).toBe('meta_unreachable')
  })

  it("waits a day after Meta's per-person marketing limit (131049) — templates only; a reply in the window is not marketing", () => {
    expect(code({ ...template, marketingLimitRecently: true })).toBe('marketing_limit')
    expect(code({ marketingLimitRecently: true })).toBe('allow')
  })

  it('outside 24 hours: at most two templates with no reply, three days apart', () => {
    expect(code({ ...template, templatesSinceCustomer: 0 })).toBe('allow')
    expect(code({ ...template, templatesSinceCustomer: 1, hoursSinceLastTemplate: 80 })).toBe('allow')
    expect(code({ ...template, templatesSinceCustomer: 1, hoursSinceLastTemplate: 50 })).toBe('template_gap')
    expect(code({ ...template, templatesSinceCustomer: 2, hoursSinceLastTemplate: 200 })).toBe('template_limit')
  })

  it('a text inside 24 hours is not held by the template limits', () => {
    expect(code({ templatesSinceCustomer: 2, hoursSinceLastTemplate: 1 })).toBe('allow')
  })

  it('facts left out block nothing (older callers)', () => expect(code({})).toBe('allow'))
})

describe('followUpGuardFacts — from what the database holds', () => {
  const now = new Date('2026-12-20T10:00:00Z')
  const h = (hours: number) => new Date(now.getTime() - hours * 3600_000)

  it('counts templates sent since the customer last wrote, and the newest one', () => {
    const f = followUpGuardFacts({
      now,
      lastCustomerAt: h(200),
      autoSends: [
        { at: h(300), kind: 'template' }, // before the customer wrote: does not count
        { at: h(150), kind: 'template' },
        { at: h(100), kind: 'text' },
        { at: h(60), kind: 'template' },
      ],
      broadcastErrors: [],
      stage: null,
    })
    expect(f).toMatchObject({ templatesSinceCustomer: 2, hoursSinceLastTemplate: 60, notInterested: false, metaStop: null, marketingLimitRecently: false })
  })

  it("reads Meta's codes from earlier failed sends", () => {
    const base = { now, lastCustomerAt: null, autoSends: [], stage: null }
    expect(followUpGuardFacts({ ...base, broadcastErrors: [{ at: h(500), message: 'Recipient opted out (code 131050)' }] }).metaStop).toBe('opted_out_marketing')
    expect(followUpGuardFacts({ ...base, broadcastErrors: [{ at: h(500), message: 'Not a WhatsApp user (code 131026)' }] }).metaStop).toBe('unreachable')
    expect(followUpGuardFacts({ ...base, broadcastErrors: [{ at: h(5), message: 'Marketing limit (code 131049)' }] }).marketingLimitRecently).toBe(true)
    expect(followUpGuardFacts({ ...base, broadcastErrors: [{ at: h(30), message: 'Marketing limit (code 131049)' }] }).marketingLimitRecently).toBe(false)
  })

  it('a newer customer message clears an old Meta stop and the not-interested reading only when newer than it', () => {
    const f = followUpGuardFacts({
      now,
      lastCustomerAt: h(10),
      autoSends: [],
      broadcastErrors: [{ at: h(500), message: 'Not a WhatsApp user (code 131026)' }],
      stage: { stage: 'not_interested', at: h(20).toISOString() },
    })
    // They wrote to us after both: they can receive messages, and they wrote again after saying no.
    expect(f.metaStop).toBeNull()
    expect(f.notInterested).toBe(false)
    expect(followUpGuardFacts({ now, lastCustomerAt: h(30), autoSends: [], broadcastErrors: [], stage: { stage: 'not_interested', at: h(20).toISOString() } }).notInterested).toBe(true)
  })
})

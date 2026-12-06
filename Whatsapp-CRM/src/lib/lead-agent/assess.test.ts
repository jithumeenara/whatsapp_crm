import { describe, expect, it } from 'vitest'
import { DEFAULT_ACCURACY_RULES } from '@/lib/ai/accuracy-rules'
import { checkDraft, parseAssessment } from './assess'
import { capabilitiesOf, normalizeMode, RECOMMENDED_MODE } from './modes'
import { nextBestAction, planSteps } from './plan'

describe('draft checks (code, not prompt)', () => {
  it('keeps a plain polite message', () => expect(checkDraft('Hi Anu, just checking if you had a chance to think about it.', DEFAULT_ACCURACY_RULES)).not.toBeNull())
  it('drops invented prices', () => {
    expect(checkDraft('The fee is ₹5,000 only', DEFAULT_ACCURACY_RULES)).toBeNull()
    expect(checkDraft('Fee is Rs. 4500', DEFAULT_ACCURACY_RULES)).toBeNull()
  })
  it('drops invented dates and times', () => {
    expect(checkDraft('Come on 12/03 please', DEFAULT_ACCURACY_RULES)).toBeNull()
    expect(checkDraft('We are free at 4:30', DEFAULT_ACCURACY_RULES)).toBeNull()
    expect(checkDraft('See you tomorrow at 5 pm', DEFAULT_ACCURACY_RULES)).toBeNull()
  })
  it('honours the business blocked phrases', () => {
    expect(checkDraft('This is a limited offer', { ...DEFAULT_ACCURACY_RULES, blocked_phrases: ['limited offer'] })).toBeNull()
  })
  it('parses the model answer and ignores a draft when none was wanted', () => {
    const raw = 'x {"score":"hot","reason":"Asked for a visit.","language":"Malayalam","draft":"Hello"} y'
    expect(parseAssessment(raw, DEFAULT_ACCURACY_RULES, true)?.draft).toBe('Hello')
    expect(parseAssessment(raw, DEFAULT_ACCURACY_RULES, false)?.draft).toBeNull()
    expect(parseAssessment('nonsense', DEFAULT_ACCURACY_RULES, true)).toBeNull()
    expect(parseAssessment('{"score":"boiling","reason":"x"}', DEFAULT_ACCURACY_RULES, true)).toBeNull()
  })
})

describe('modes', () => {
  it('unknown or missing values mean off', () => {
    for (const v of [undefined, null, '', 'AUTOPILOT', 'on', 3]) expect(normalizeMode(v)).toBe('off')
  })
  it('assist is the recommended mode', () => expect(RECOMMENDED_MODE).toBe('assist'))
  it('only autopilot may send; only assist and autopilot write', () => {
    expect(capabilitiesOf('off')).toEqual({ recommends: false, writesInternally: false, draftsMessages: false, sendsMessages: false })
    expect(capabilitiesOf('suggest').writesInternally).toBe(false)
    expect(capabilitiesOf('assist').sendsMessages).toBe(false)
    expect(capabilitiesOf('autopilot').sendsMessages).toBe(true)
  })
})

describe('plan', () => {
  const base = { status: 'new', assignedTo: 'u', lost: false, won: false, score: 'warm', hoursUntouched: 1, slaWarnHours: 24, slaBreachHours: 72, hasPendingFollowUp: true, customerMessages: 1, lastSender: 'agent' as const, hoursSinceLastMessage: 1, qualifiedRecently: false }
  it('a healthy lead needs nothing', () => expect(planSteps(base)).toEqual([]))
  it('a waiting customer is the top recommendation', () => {
    const s = planSteps({ ...base, lastSender: 'customer', hoursSinceLastMessage: 5, assignedTo: null })
    expect(nextBestAction(s)?.kind).toBe('nudge')
  })
  it('every step explains itself', () => {
    for (const s of planSteps({ ...base, assignedTo: null, hasPendingFollowUp: false, customerMessages: 4, hoursUntouched: 100, hoursSinceLastMessage: 40 })) expect(s.why.length).toBeGreaterThan(10)
  })
})

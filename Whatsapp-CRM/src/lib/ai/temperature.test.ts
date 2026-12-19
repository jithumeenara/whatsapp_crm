import { describe, expect, it } from 'vitest'
import { EMPTY_MEMORY, type ConversationMemory } from './conversation-memory'
import { decideStage, mayApplyScore, parseTemperatureSettings, readStoredStage, scoreForStage, type StageReading } from './temperature'

const withFacts = (n: number): ConversationMemory => ({
  ...EMPTY_MEMORY,
  facts: Array.from({ length: n }, (_, i) => ({ key: `k${i}`, value: 'v', evidence: 'v' })),
})
const customer = ['Hi, what is the fee for the driving course?', 'Ente peru Rahul, two wheeler venam', 'naale join cheyyan pattumo?']
const decide = (raw: unknown, facts = 0, previous: StageReading | null = null) =>
  decideStage(raw, { customerTexts: customer, memory: withFacts(facts), previous, now: new Date('2026-12-19T10:00:00Z') })

describe('settings', () => {
  it('off unless a known mode is stored', () => {
    expect(parseTemperatureSettings(null)).toEqual({ mode: 'off' })
    expect(parseTemperatureSettings({ mode: 'ACT' })).toEqual({ mode: 'off' })
    expect(parseTemperatureSettings({ mode: 'observe' })).toEqual({ mode: 'observe' })
  })
})

describe('decideStage — the model proposes, code decides', () => {
  it('a quote the customer never wrote is dropped, and without a quote it is only an enquiry', () => {
    const r = decide({ stage: 'interested', evidence: ['I want to buy today'], reason: 'r', signals: [] }, 2)!
    expect(r.evidence).toEqual([])
    expect(r.stage).toBe('enquiry')
    expect(r.proposed).toBe('interested')
  })

  it('an FAQ-only chat is never hot, however sure the model is', () => {
    const r = decide({ stage: 'hot', evidence: ['what is the fee'], signals: ['asked_price'] }, 0)!
    expect(r.stage).toBe('interested')
    expect(r.proposed).toBe('hot')
  })

  it('hot needs a buying move and at least one detail they gave', () => {
    const noMove = decide({ stage: 'hot', evidence: ['two wheeler venam'], signals: ['asked_price'] }, 2)!
    expect(noMove.stage).toBe('qualified')
    const hot = decide({ stage: 'hot', evidence: ['naale join cheyyan pattumo'], signals: ['gave_timeline', 'made_up'] }, 1)!
    expect(hot.stage).toBe('hot')
    expect(hot.signals).toEqual(['gave_timeline'])
    expect(hot.proposed).toBeNull()
  })

  it('qualified needs two details', () => {
    expect(decide({ stage: 'qualified', evidence: ['two wheeler venam'] }, 1)!.stage).toBe('interested')
    expect(decide({ stage: 'qualified', evidence: ['two wheeler venam'] }, 2)!.stage).toBe('qualified')
  })

  it('converted is not the model\'s to say; no stage keeps the previous reading', () => {
    const prev = decide({ stage: 'interested', evidence: ['two wheeler venam'] }, 1)
    expect(decide({ stage: 'converted', evidence: ['two wheeler venam'] }, 1, prev)).toBe(prev)
    expect(decide(null, 1, prev)).toBe(prev)
    expect(decide({}, 1, null)).toBeNull()
  })

  it('quotes are capped, cleaned and matched ignoring case and punctuation', () => {
    const r = decide({ stage: 'interested', evidence: ['ENTE PERU RAHUL!', 'two wheeler venam', 'what is the fee', 'naale join'], reason: 'a\nb' }, 1)!
    expect(r.evidence).toHaveLength(3)
    expect(r.reason).toBe('a b')
  })

  it('keeps what an earlier reading applied, so a person\'s change can be told apart', () => {
    const prev = { ...decide({ stage: 'interested', evidence: ['two wheeler venam'] }, 1)!, applied: { lead_id: 'L1', score: 'Warm' } }
    expect(decide({ stage: 'enquiry' }, 1, prev)!.applied).toEqual({ lead_id: 'L1', score: 'Warm' })
  })

  it('a stored reading reads back safely', () => {
    expect(readStoredStage({ stage: 'casino' })).toBeNull()
    expect(readStoredStage({ stage: 'hot', evidence: ['x'], signals: ['gave_timeline', 'nope'], applied: { lead_id: 1 } })).toMatchObject({
      stage: 'hot',
      signals: ['gave_timeline'],
      applied: null,
    })
  })
})

describe('the lead score', () => {
  const opts = ['Hot', 'Warm', 'Cold']
  it('maps stages to the usual levels; enquiry changes nothing; own labels are never guessed', () => {
    expect(scoreForStage('hot', opts)).toBe('Hot')
    expect(scoreForStage('qualified', opts)).toBe('Warm')
    expect(scoreForStage('not_interested', opts)).toBe('Cold')
    expect(scoreForStage('enquiry', opts)).toBeNull()
    expect(scoreForStage('hot', ['A', 'B', 'C'])).toBeNull()
  })

  it('never overwrites a score a person chose', () => {
    // Untouched default: may move.
    expect(mayApplyScore({ current: 'warm', target: 'Hot', leadId: 'L1', applied: null })).toBe(true)
    // A person set Cold by hand: left alone.
    expect(mayApplyScore({ current: 'Cold', target: 'Hot', leadId: 'L1', applied: null })).toBe(false)
    // The AI set Hot, nobody changed it: may move again.
    expect(mayApplyScore({ current: 'Hot', target: 'Cold', leadId: 'L1', applied: { lead_id: 'L1', score: 'Hot' } })).toBe(true)
    // The AI set Hot, a person then chose Warm: left alone.
    expect(mayApplyScore({ current: 'Warm', target: 'Hot', leadId: 'L1', applied: { lead_id: 'L1', score: 'Hot' } })).toBe(false)
    // Same value, or nothing to set: no change.
    expect(mayApplyScore({ current: 'Hot', target: 'Hot', leadId: 'L1', applied: null })).toBe(false)
    expect(mayApplyScore({ current: 'warm', target: null, leadId: 'L1', applied: null })).toBe(false)
  })
})

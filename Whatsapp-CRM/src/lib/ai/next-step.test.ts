import { describe, expect, it } from 'vitest'
import { EMPTY_MEMORY, type ConversationMemory } from './conversation-memory'
import { PLAYBOOK_PRESETS } from './playbook'
import { decideNextStep, describeNextStep, nextStepBlock, parseNextStepSettings, readStoredNextStep } from './next-step'
import type { StageReading } from './temperature'

const pb = PLAYBOOK_PRESETS.driving_school.playbook
const mem = (...keys: string[]): ConversationMemory => ({ ...EMPTY_MEMORY, facts: keys.map((key) => ({ key, value: 'x', evidence: 'x' })) })
const stage = (s: StageReading['stage']): StageReading => ({ stage: s, reason: '', evidence: ['x'], signals: [], proposed: null, at: '' })
const now = new Date('2026-12-19T15:00:00Z')
const decide = (action: unknown, over: Partial<Parameters<typeof decideNextStep>[1]> = {}) =>
  decideNextStep({ action, reason: 'r\nr' }, { memory: mem(), playbook: pb, stage: stage('interested'), closedUntil: null, lastCustomerAt: now, now, ...over })

describe('settings', () => {
  it('off unless a known mode is stored', () => {
    expect(parseNextStepSettings({ mode: 'act' })).toEqual({ mode: 'act' })
    expect(parseNextStepSettings({ mode: 'push' })).toEqual({ mode: 'off' })
  })
})

describe('decideNextStep — the model proposes, code decides', () => {
  it('ask_detail asks for the first detail memory does not hold — chosen in code', () => {
    const n = decide('ask_detail', { memory: mem('vehicle_type') })!
    expect(n.action).toBe('ask_detail')
    expect(n.detail).toBe("Do they have a learner's licence already")
    expect(n.reason).toBe('r r')
  })

  it('with every detail known, asking becomes offering the step', () => {
    const n = decide('ask_detail', { memory: mem('vehicle_type', 'learner_licence', 'class_time', 'learner_name') })!
    expect(n).toMatchObject({ action: 'offer_step', step: 'Join the course', proposed: 'ask_detail' })
  })

  it('an enquiry is answered, not pushed', () => {
    expect(decide('offer_step', { stage: stage('enquiry') })!).toMatchObject({ action: 'ask_detail', proposed: 'offer_step' })
    expect(decide('offer_step', { stage: null, playbook: null })!).toMatchObject({ action: 'answer' })
  })

  it('nothing is pushed on someone who said no', () => {
    for (const a of ['offer_step', 'ask_detail', 'follow_up']) expect(decide(a, { stage: stage('not_interested') })!.action).toBe('none')
  })

  it('offering while closed for the day says when it opens', () => {
    const n = decide('offer_step', { stage: stage('hot'), closedUntil: 'Monday 9:00 AM' })!
    expect(n.when).toBe('Monday 9:00 AM')
    expect(describeNextStep(n)).toBe('Offer: Join the course (opens Monday 9:00 AM)')
    expect(nextStepBlock(n)).toMatch(/opens Monday 9:00 AM, so offer that time, not today/)
  })

  it('a follow-up after 24 hours of silence needs a template', () => {
    const n = decide('follow_up', { lastCustomerAt: new Date(now.getTime() - 25 * 3600_000) })!
    expect(n.needsTemplate).toBe(true)
    expect(describeNextStep(n)).toMatch(/approved template/)
    expect(decide('follow_up')!.needsTemplate).toBe(false)
  })

  it('an unknown action is ignored; a stored one reads back safely', () => {
    expect(decide('sell_harder')).toBeNull()
    expect(decide(undefined)).toBeNull()
    expect(readStoredNextStep({ action: 'casino' })).toBeNull()
    expect(readStoredNextStep({ action: 'offer_step', step: 'Join\n', needsTemplate: 'yes' })).toMatchObject({ step: 'Join', needsTemplate: false })
  })

  it('the reply is told one thing, and the customer wins', () => {
    expect(nextStepBlock(decide('ask_detail')!)).toMatch(/^NEXT STEP .*ask only for: Two-wheeler, four-wheeler or both\. If their latest message changes things, follow their message\.$/)
    expect(nextStepBlock(decide('handover')!)).toBe('')
  })
})

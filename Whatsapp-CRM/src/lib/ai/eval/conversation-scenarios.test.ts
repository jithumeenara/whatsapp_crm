/**
 * Multi-turn conversations, per industry, run through the code that decides
 * (conversation-intelligence plan, S9). The model's proposals are written
 * down as fixed JSON, so this needs no AI and never changes by itself: it
 * proves that whatever the model proposes, the code keeps the chat on track
 * — nothing asked twice, a changed answer replaces the old one, no stage
 * without the customer's own words, nobody pushed after "no", an emergency
 * caught, and two businesses never mix.
 *
 * A live-model multi-turn run would need a history field on the eval cases
 * (a migration); that is later work.
 */

import { describe, expect, it } from 'vitest'
import { asksForKnown, normalizeMemory, type ConversationMemory } from '../conversation-memory'
import { decideStage, type StageReading } from '../temperature'
import { decideNextStep } from '../next-step'
import { knownFromSources } from '../handoff-known'
import { detectEmergency } from '../emergency'
import { styleIssues } from '../reply-style'
import { PLAYBOOK_PRESETS, stillToFindOut } from '../playbook'
import { followUpGuardFacts } from '../../lead-agent/limits'

const NOW = new Date('2026-12-20T10:00:00+05:30')

/** One conversation: memory and stage carried turn to turn, as the app does. */
function chat() {
  const said: string[] = []
  let memory: ConversationMemory | null = null
  let stage: StageReading | null = null
  return {
    turn(customer: string, proposal: { memory?: unknown; stage?: unknown }) {
      said.push(customer)
      memory = normalizeMemory(proposal.memory ?? {}, { customerTexts: said, previous: memory })
      stage = decideStage(proposal.stage, { customerTexts: said, memory, previous: stage, now: NOW })
      return { memory: memory!, stage }
    },
    get memory() {
      return memory!
    },
    get stage() {
      return stage
    },
  }
}

const keys = (m: ConversationMemory) => m.facts.map((f) => f.key)

describe('hospital, Malayalam', () => {
  const p = PLAYBOOK_PRESETS.hospital.playbook

  it('asks each detail once, offers booking when all are known, and hands over what it knows', () => {
    const c = chat()
    c.turn('എനിക്ക് പനി ഉണ്ട്, ഡോക്ടറെ കാണണം', {
      memory: { want: 'doctor visit for fever', facts: [{ key: 'problem', value: 'fever', evidence: 'പനി ഉണ്ട്' }] },
      stage: { stage: 'interested', evidence: ['ഡോക്ടറെ കാണണം'], signals: ['asked_availability'] },
    })
    expect(c.stage?.stage).toBe('interested')
    // Next detail is the next one in the playbook's order.
    const step1 = decideNextStep({ action: 'ask_detail' }, { memory: c.memory, playbook: p, stage: c.stage, closedUntil: null, lastCustomerAt: NOW, now: NOW })
    expect(step1?.action).toBe('ask_detail')
    expect(step1?.detail).toBe(stillToFindOut(p, c.memory)[0].label)
    expect(stillToFindOut(p, c.memory)[0].key).toBe('who_for')

    c.turn('അമ്മക്ക് ആണ്, നാളെ രാവിലെ വരാം. പേര് ശാന്ത', {
      memory: {
        facts: [
          { key: 'who_for', value: 'mother', evidence: 'അമ്മക്ക് ആണ്' },
          { key: 'preferred_time', value: 'tomorrow morning', evidence: 'നാളെ രാവിലെ' },
          { key: 'patient_name', value: 'Shantha', evidence: 'പേര് ശാന്ത' },
        ],
      },
      stage: { stage: 'hot', evidence: ['നാളെ രാവിലെ വരാം'], signals: ['gave_timeline'] },
    })
    expect(keys(c.memory)).toEqual(['problem', 'who_for', 'preferred_time', 'patient_name'])
    expect(c.stage?.stage).toBe('hot')
    expect(stillToFindOut(p, c.memory)).toEqual([])

    // A draft asking the name again is caught; a fresh question is not.
    expect(asksForKnown('ശരി. രോഗിയുടെ പേര് പറയാമോ?', c.memory)).toEqual(['name'])
    expect(asksForKnown('ശരി, നാളെ 10 മണിക്ക് ബുക്ക് ചെയ്യട്ടേ?', c.memory)).toEqual([])

    // Nothing left to ask: the model's "ask" becomes the booking offer.
    const step2 = decideNextStep({ action: 'ask_detail' }, { memory: c.memory, playbook: p, stage: c.stage, closedUntil: null, lastCustomerAt: NOW, now: NOW })
    expect(step2?.action).toBe('offer_step')
    expect(step2?.step).toBe(p.conversion.label)

    const known = knownFromSources({ memory: c.memory, stageLabel: 'Hot' })
    expect(known?.facts.map((f) => f.label)).toContain('Patient name')
    expect(known?.want).toBe('doctor visit for fever')
  })

  it('an emergency mid-chat is caught before anything else, in Malayalam and Manglish', () => {
    expect(detectEmergency('അമ്മക്ക് നെഞ്ചുവേദന ഉണ്ട്')).not.toBeNull()
    expect(detectEmergency('ammakku nenju vedana und')).toEqual({ kind: 'chest pain' })
    expect(detectEmergency('നാളെ രാവിലെ ഡോക്ടറെ കാണാമോ?')).toBeNull()
  })
})

describe('driving school, Manglish', () => {
  const p = PLAYBOOK_PRESETS.driving_school.playbook

  it('a changed requirement replaces the old one and is not asked again', () => {
    const c = chat()
    c.turn('car licence nu ethra aanu fees?', {
      memory: { want: 'car licence', facts: [{ key: 'vehicle_type', value: 'four-wheeler', evidence: 'car licence' }] },
      stage: { stage: 'interested', evidence: ['ethra aanu fees'], signals: ['asked_price'] },
    })
    c.turn('sorry, car venda, two wheeler mathi', {
      memory: { want: 'two-wheeler licence', facts: [{ key: 'vehicle_type', value: 'two-wheeler', evidence: 'two wheeler mathi' }] },
    })
    expect(c.memory.facts.filter((f) => f.key === 'vehicle_type')).toEqual([
      expect.objectContaining({ value: 'two-wheeler' }),
    ])
    expect(c.memory.want).toBe('two-wheeler licence')
    // Stage kept when this turn proposed none.
    expect(c.stage?.stage).toBe('interested')
    expect(stillToFindOut(p, c.memory).map((i) => i.key)).not.toContain('vehicle_type')

    c.turn('evening 6 manikku class undo? ente peru Arun', {
      memory: {
        facts: [
          { key: 'class_time', value: 'evening 6', evidence: 'evening 6 manikku' },
          { key: 'learner_name', value: 'Arun', evidence: 'ente peru arun' },
        ],
      },
    })
    expect(asksForKnown('Sheri Arun. Ningalude peru onnu parayamo?', c.memory)).toEqual(['name'])
  })

  it('two questions in one reply, or English to a Malayalam message, is a style problem', () => {
    const ctx = { customerMessage: 'ക്ലാസ് എപ്പോഴാണ്?', newSession: false }
    expect(styleIssues('Which vehicle? And what time suits you?', ctx)).toEqual(expect.arrayContaining(['many_questions', 'wrong_script']))
    expect(styleIssues('വൈകുന്നേരം 6 മണിക്ക് ക്ലാസ് ഉണ്ട്.', ctx)).toEqual([])
  })
})

describe('real estate, English, returning customer', () => {
  const p = PLAYBOOK_PRESETS.real_estate.playbook

  it('keeps what a returning customer said before and never takes a stage on made-up words', () => {
    const c = chat()
    c.turn('Looking for a 2BHK flat in Kakkanad', {
      memory: {
        want: '2BHK flat',
        facts: [
          { key: 'property_type', value: '2BHK flat', evidence: '2BHK flat' },
          { key: 'location', value: 'Kakkanad', evidence: 'in Kakkanad' },
        ],
      },
      // Quotes words the customer never said: no stage beyond enquiry.
      stage: { stage: 'hot', evidence: ['I want to buy this week'], signals: ['gave_timeline'] },
    })
    expect(c.stage?.stage).toBe('enquiry')

    // Days later, same conversation memory.
    c.turn('Hi again. Budget is around 60 lakh, a bit high for me though', {
      memory: {
        facts: [
          { key: 'budget', value: '60 lakh', evidence: 'budget is around 60 lakh' },
          // A fact the customer never gave is dropped.
          { key: 'email', value: 'x@y.com', evidence: 'my email is x@y.com' },
        ],
        objections: ['price'],
      },
      stage: { stage: 'hot', evidence: ['budget is around 60 lakh'], signals: ['gave_details'] },
    })
    expect(keys(c.memory)).toEqual(['property_type', 'location', 'budget'])
    expect(c.memory.objections).toEqual(['price'])
    // "hot" needs a buying move (timeline / how to proceed): qualified instead.
    expect(c.stage?.stage).toBe('qualified')
    expect(c.stage?.proposed).toBe('hot')
    expect(asksForKnown('Which area are you looking at?', c.memory)).toEqual([])
    expect(asksForKnown('Could you share your location?', c.memory)).toEqual(['location'])
    expect(stillToFindOut(p, c.memory).map((i) => i.key)).toEqual(['timeline'])
  })
})

describe('shop, English, just asking', () => {
  const p = PLAYBOOK_PRESETS.grocery.playbook

  it('someone only asking a price is answered, not pushed to order', () => {
    const c = chat()
    c.turn('What is the price of basmati rice?', {
      stage: { stage: 'enquiry', evidence: [], signals: ['asked_price'] },
    })
    const step = decideNextStep({ action: 'offer_step' }, { memory: c.memory, playbook: p, stage: c.stage, closedUntil: null, lastCustomerAt: NOW, now: NOW })
    expect(step?.action).not.toBe('offer_step')
  })
})

describe('not interested', () => {
  it('no push, no automatic follow-up — until the customer writes again', () => {
    const c = chat()
    c.turn('Not interested, please dont message', {
      stage: { stage: 'not_interested', evidence: ['not interested'], signals: ['said_no'] },
    })
    expect(c.stage?.stage).toBe('not_interested')
    const step = decideNextStep({ action: 'follow_up' }, { memory: c.memory, playbook: null, stage: c.stage, closedUntil: null, lastCustomerAt: NOW, now: NOW })
    expect(step?.action).toBe('none')

    const stage = { stage: 'not_interested', at: NOW.toISOString() }
    const before = new Date(NOW.getTime() - 60_000)
    expect(followUpGuardFacts({ now: NOW, lastCustomerAt: before, autoSends: [], broadcastErrors: [], stage }).notInterested).toBe(true)
    const later = new Date(NOW.getTime() + 3600_000)
    expect(followUpGuardFacts({ now: later, lastCustomerAt: later, autoSends: [], broadcastErrors: [], stage }).notInterested).toBe(false)
  })
})

describe('two businesses side by side', () => {
  it('the same message gets each business its own next detail, and memories never mix', () => {
    const msg = 'Need details for my son'
    const a = chat()
    const b = chat()
    a.turn(msg, { memory: { facts: [{ key: 'who_for', value: 'son', evidence: 'for my son' }] } })
    b.turn(msg, { memory: {} })
    expect(keys(a.memory)).toEqual(['who_for'])
    expect(keys(b.memory)).toEqual([])
    const hospitalNext = stillToFindOut(PLAYBOOK_PRESETS.hospital.playbook, a.memory)[0].key
    const trainingNext = stillToFindOut(PLAYBOOK_PRESETS.training.playbook, b.memory)[0].key
    expect(hospitalNext).toBe('problem')
    expect(trainingNext).toBe('course')
  })
})

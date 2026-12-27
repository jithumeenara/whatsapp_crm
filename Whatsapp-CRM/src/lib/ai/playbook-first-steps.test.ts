/**
 * Rebuild phase 3: "when the customer… → first step → go further when… →
 * urgent if…" rows in the industry playbook, read by understand, decided in
 * code, followed by the reply with "On".
 * SP Fort, 2026-12-20: "bad headache" went straight to Neurology; the
 * business wants General OP first.
 */
import { describe, expect, it } from 'vitest'
import { PLAYBOOK_PRESETS, PLAYBOOK_LIMITS, normalizePlaybook, type PresetId } from './playbook'
import { buildUnderstandPrompt, normalizeUnderstanding, type Understanding } from './turn-understand'
import { decideReply } from './turn-decide'
import { planPromptBlock } from './turn-act'
import { readStoredPlan, type StoredPlan } from './turn-practice'

const ROW = { when: 'describes a common symptom', first: 'General OP consultation', further: 'they ask for a specialist or were referred', urgent: 'chest pain or breathing trouble' }

const read = (over: Partial<Understanding> = {}): Understanding => ({
  want: 'what to do for a headache', intent: 'question', emotion: 'worried', redFlag: false, wantsPerson: false, tables: [], lookFor: '',
  situation: 1, further: false, ...over,
})

const ctx = { emergencyByCode: false, awaitingHuman: false, nextStep: null, firstSteps: [ROW] }

describe('playbook rows', () => {
  it('keeps cleaned rows and drops rows without "when" or a first step', () => {
    const p = normalizePlaybook({ goal: 'g', first_steps: [ROW, { when: 'x' }, { first: 'y' }, { ...ROW, when: '  line\nbreak  ' }] })!
    expect(p.first_steps).toEqual([ROW, { ...ROW, when: 'line break' }])
  })

  it('caps the rows', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ when: `case ${i}`, first: 'f' }))
    expect(normalizePlaybook({ goal: 'g', first_steps: many })!.first_steps).toHaveLength(PLAYBOOK_LIMITS.firstSteps)
  })

  it('has no rows field when there are none, so older playbooks read the same', () => {
    expect(normalizePlaybook({ goal: 'g' })).not.toHaveProperty('first_steps')
  })

  it('ships rows for the owner\'s five kinds of business', () => {
    const owners: PresetId[] = ['hospital', 'training', 'electronics', 'grocery', 'clothing', 'furniture', 'sports', 'beauty_store', 'real_estate', 'driving_school']
    for (const id of owners) expect(PLAYBOOK_PRESETS[id].playbook.first_steps?.length, id).toBeGreaterThan(0)
    const symptom = PLAYBOOK_PRESETS.hospital.playbook.first_steps!.find((r) => /symptom/i.test(r.when))!
    expect(symptom.first).toMatch(/general/i)
    expect(symptom.further).toMatch(/specialist|referred/i)
  })
})

describe('understand reads the situation', () => {
  it('lists the rows, numbered, inside the data fence, with the extra urgent signs', () => {
    const prompt = buildUnderstandPrompt({ history: [], customerMessage: 'bad headache', tableNames: [], situations: [ROW.when], urgentAlso: [ROW.urgent] })
    expect(prompt).toContain('1. describes a common symptom')
    expect(prompt).toContain('chest pain or breathing trouble')
  })

  it('keeps a situation number only when it is on the list', () => {
    expect(normalizeUnderstanding({ situation: 1, further: true }, [], 2)).toMatchObject({ situation: 1, further: true })
    expect(normalizeUnderstanding({ situation: 3 }, [], 2)).toMatchObject({ situation: 0, further: false })
    expect(normalizeUnderstanding({ situation: '1' }, [], 2)).toMatchObject({ situation: 0 })
    expect(normalizeUnderstanding({ situation: 1.5 }, [], 2)).toMatchObject({ situation: 0 })
  })

  it('has no situation fields when the business has no rows', () => {
    expect(normalizeUnderstanding({ situation: 1 }, [])).not.toHaveProperty('situation')
  })
})

describe('decide puts the first step on the plan', () => {
  it('a common symptom gets the first step, not the specialist', () => {
    const plan = decideReply(read(), ctx)
    expect(plan.first).toBe('General OP consultation')
    expect(plan.action).toBe('answer')
  })

  it('no first step when they asked to go further, or nothing matched', () => {
    expect(decideReply(read({ further: true }), ctx).first).toBeNull()
    expect(decideReply(read({ situation: 0 }), ctx).first).toBeNull()
  })

  it('never overrides an emergency, a waiting person, a request for a person, anger or goodbye', () => {
    expect(decideReply(read({ redFlag: true }), ctx).first).toBeNull()
    expect(decideReply(read(), { ...ctx, awaitingHuman: true }).first).toBeNull()
    expect(decideReply(read({ wantsPerson: true }), ctx).first).toBeNull()
    expect(decideReply(read({ emotion: 'angry' }), ctx).first).toBeNull()
    expect(decideReply(read({ intent: 'thanks_or_bye' }), ctx).first).toBeNull()
  })

  it('keeps the next step beside the first step', () => {
    const plan = decideReply(read(), { ...ctx, nextStep: { action: 'offer_step', step: 'Book a consultation', detail: null } as never })
    expect(plan).toMatchObject({ action: 'offer_step', step: 'Book a consultation', first: 'General OP consultation' })
  })
})

describe('the reply follows it with "On"', () => {
  const stored = (over: Partial<StoredPlan>): StoredPlan => ({
    mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null, intent: 'question', emotion: 'calm',
    red_flag: false, wants_person: false, tables: [], want: '', ms: 1, first: 'General OP consultation', ...over,
  })

  it('says where this business starts', () => {
    for (const action of ['answer', 'answer_and_ask', 'offer_step'] as const) {
      const block = planPromptBlock(stored({ action }))
      expect(block, action).toContain('"General OP consultation"')
      expect(block, action).toMatch(/only when they ask/i)
    }
  })

  it('is left out of an emergency or a goodbye', () => {
    expect(planPromptBlock(stored({ action: 'emergency' }))).not.toContain('General OP')
    expect(planPromptBlock(stored({ action: 'close' }))).not.toContain('General OP')
  })

  it('is kept in the stored plan for the Sources box', () => {
    expect(readStoredPlan(stored({}))?.first).toBe('General OP consultation')
    expect(readStoredPlan({ ...stored({}), first: 42 })?.first).toBeNull()
  })
})

describe('a long first step', () => {
  it('reaches the reply prompt whole, up to the 160 a row keeps', () => {
    const first = `${'A general consultation first '.repeat(5)}end`.slice(0, 160)
    const block = planPromptBlock({ mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null, intent: 'question', emotion: 'calm', red_flag: false, wants_person: false, tables: [], want: '', ms: 1, first })
    expect(first.length).toBeGreaterThan(120)
    expect(block).toContain(first.trim())
  })
})

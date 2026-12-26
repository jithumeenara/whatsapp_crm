import { describe, expect, it } from 'vitest'
import { planBreaches, planCorrection } from './turn-act'
import type { StoredPlan } from './turn-practice'

// Bug (SP Fort live chat, 2026-12-23): in the middle of a booking the reply
// said "our team will contact you", though nobody had asked for a person and
// nothing needed one. With "On", a reply whose plan is not to offer a
// person may not promise one; it is written once more.

const base: StoredPlan = {
  mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null,
  intent: 'question', emotion: 'calm', red_flag: false, wants_person: false, tables: [], want: '', ms: 0,
}
const p = (over: Partial<StoredPlan>): StoredPlan => ({ ...base, ...over })

describe('a person promised when the plan did not offer one', () => {
  it('is a breach for answer, ask, next step and close', () => {
    for (const action of ['answer', 'answer_and_ask', 'offer_step', 'close'] as const) {
      expect(planBreaches('Dr. Murty sees patients on Wednesday. Our team will contact you shortly.', p({ action })), action).toContain('person_promised')
    }
    expect(planBreaches('Dr. Murty is there on Wednesday. Team ningale vilikkum.', base)).toContain('person_promised')
  })

  it('is fine when the plan offers a person, or in an emergency', () => {
    for (const action of ['offer_person', 'calm_and_offer_person', 'emergency'] as const) {
      expect(planBreaches('Our team will contact you shortly.', p({ action }))).not.toContain('person_promised')
    }
  })

  it('a reply with no promise is not touched', () => {
    expect(planBreaches('Dr. Murty sees patients on Wednesday, 2 to 3 PM.', base)).toEqual([])
  })

  it('the correction says what to do instead', () => {
    expect(planCorrection(['person_promised'])).toMatch(/do not say .*(colleague|team).*contact/i)
  })
})

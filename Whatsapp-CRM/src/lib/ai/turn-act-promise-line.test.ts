import { describe, expect, it } from 'vitest'
import { planPromptBlock } from './turn-act'
import type { StoredPlan } from './turn-practice'

// SP Fort live chat (2026-12-23): mid-booking, "our team will contact you"
// though nothing needed a person. Blocking the promise in code also blocked
// the ones the business needs (review 2026-12-26), and a promise already
// alerts the team (auto-reply promisedPerson). So the plan tells the reply
// when not to make one; nothing is removed after it is written.

const base: StoredPlan = {
  mode: 'act', understood: true, action: 'answer', rule: 'default', ask: null, step: null,
  intent: 'question', emotion: 'calm', red_flag: false, wants_person: false, tables: [], want: '', ms: 0,
}
const p = (over: Partial<StoredPlan>): StoredPlan => ({ ...base, ...over })
const NO_PROMISE = /do not say a colleague or the team will contact them unless you cannot give what they asked/i

describe('no team promise the plan did not ask for', () => {
  it('answer, ask one thing and offer a step say when not to promise', () => {
    for (const action of ['answer', 'answer_and_ask', 'offer_step'] as const) {
      expect(planPromptBlock(p({ action, ask: 'Which day?', step: 'Book a slot' })), action).toMatch(NO_PROMISE)
    }
  })

  it('not where a person is offered, already coming, or in an emergency or goodbye', () => {
    for (const plan of [
      p({ action: 'offer_person' }),
      p({ action: 'calm_and_offer_person' }),
      p({ action: 'emergency' }),
      p({ action: 'close', rule: 'thanks_or_bye' }),
      p({ action: 'answer', rule: 'awaiting_person' }),
    ]) {
      expect(planPromptBlock(plan), `${plan.action}/${plan.rule}`).not.toMatch(NO_PROMISE)
    }
  })
})

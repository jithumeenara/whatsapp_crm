/**
 * Bug (SP Fort, Jikku, 27 Dec 2026, 6:09–6:12 pm): every reply ended by
 * offering a booking again, in new words each time, while the customer asked
 * about the canteen and Urology. The old check needs most words to match,
 * so "ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?" and "ബുക്കിംഗുമായി ബന്ധപ്പെട്ട്
 * സഹായിക്കേണ്ടതുണ്ടോ?" counted as different questions. The Malayalam
 * replies below are the real ones.
 *
 * The rule is given before the reply is written (review: blocking it after
 * also blocked "Shall I book 10 am for you?" once they had said yes, and the
 * rewrite has no tools). Only the model sees whether they just said yes.
 */
import { describe, expect, it } from 'vitest'
import { offeredRecently, planBreaches, planPromptBlock } from './turn-act'
import type { StoredPlan } from './turn-practice'

const plan = (action: StoredPlan['action'], step: string | null = null): StoredPlan =>
  ({ mode: 'act', action, rule: 'default', ask: null, step, first: null }) as unknown as StoredPlan

const ORTHO = 'നാളെ (തിങ്കൾ) വൈകുന്നേരം ഓർത്തോപീഡിക്സ് വിഭാഗത്തിൽ Dr. ABHIJITH C ANIL (Consultant) ലഭ്യമാണ്.\n\nനിങ്ങൾക്ക് കൺസൾട്ടേഷൻ ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
const CANTEEN = 'ഹോസ്പിറ്റൽ കാന്റീൻ സൗകര്യത്തെക്കുറിച്ചുള്ള കൃത്യമായ വിവരങ്ങൾ ലഭ്യമല്ല.\n\nകൺസൾട്ടേഷൻ ബുക്കിംഗുമായി ബന്ധപ്പെട്ട് സഹായിക്കേണ്ടതുണ്ടോ?'
const UROLOGY = 'യൂറോളജി വിഭാഗത്തിലെ ഡോക്ടർ:\n\n- Dr. N.P SASIKUMAR — Senior Consultant\n\nഅദ്ദേഹത്തിന്റെ ഒ.പി സമയങ്ങളോ മറ്റ് വിവരങ്ങളോ അറിയണമെന്നുണ്ടോ?'
const NO_REOFFER = /already offered the next step/

describe('an offer made in the last replies is not made again', () => {
  it('sees the booking offer in the real replies, in any words', () => {
    expect(offeredRecently([ORTHO])).toBe(true)
    expect(offeredRecently([CANTEEN, UROLOGY])).toBe(true)
  })

  it.each([
    'Would you like to book a visit?',
    'Shall I register you for the demo class?',
    'Do you want to place an order?',
    'Should I arrange a site visit for you?',
  ])('any business: %s', (earlier) => {
    expect(offeredRecently([earlier])).toBe(true)
  })

  it('a question that is not an offer, or a step of one, is not counted', () => {
    expect(offeredRecently([UROLOGY])).toBe(false)
    expect(offeredRecently(['Which date would you like to book?'])).toBe(false)
    expect(offeredRecently(['ബുക്ക് ചെയ്യാൻ രോഗിയുടെ പേര് പറയാമോ?'])).toBe(false)
  })

  it('only the last two replies count, so an offer can come back later', () => {
    expect(offeredRecently([ORTHO, UROLOGY, 'പാർക്കിംഗ് സൗജന്യമാണ്.'])).toBe(false)
  })

  it('the reply is told not to offer again, and to go on if they said yes', () => {
    const block = planPromptBlock(plan('answer'), [CANTEEN, UROLOGY])
    expect(block).toMatch(NO_REOFFER)
    expect(block).toMatch(/unless they have just said yes/)
  })

  it('an offer_step plan does not ask for the offer a second time', () => {
    const block = planPromptBlock(plan('offer_step', 'Book a consultation'), [ORTHO])
    expect(block).toMatch(NO_REOFFER)
    expect(block).not.toMatch(/Then offer this next step/)
    expect(planPromptBlock(plan('offer_step', 'Book a consultation'), [UROLOGY])).toMatch(/Then offer this next step/)
  })

  it('no line when nothing was offered', () => {
    expect(planPromptBlock(plan('answer'), [UROLOGY])).not.toMatch(NO_REOFFER)
  })

  // Review: these are the next step after a yes, in every industry; the
  // reply must not be rewritten for them.
  it.each([
    "May I have the patient's name and age for the appointment?",
    'Great. Do you want the 10 am slot or the 4 pm slot?',
    'Dr. Asha is free tomorrow at 10 am. Shall I book it for you?',
    'ശരി. നാളെ രാവിലെ 10 മണിക്ക് ഡോ. ആശയുടെ അടുത്ത് ബുക്ക് ചെയ്യട്ടെ?',
    'Do you want me to register you for the Saturday batch?',
    'Should I place the order for 2 kg?',
    'Should I confirm the site visit for Sunday 11 am?',
  ])('a confirm step after yes is never blocked: %s', (reply) => {
    expect(planBreaches(reply, plan('answer'), ['Would you like to book an appointment?'])).toEqual([])
  })
})

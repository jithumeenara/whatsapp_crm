/**
 * Bug (live test, SP Fort, 27 Dec 2026, 3:58–4:01 pm): after offering a
 * Paediatrics booking, the assistant ended its next two replies — about an
 * MRI, then "are you a robot?" — with the same booking question again.
 * The customer had moved on; a receptionist asks once and then answers
 * what is asked. The words below are the real replies.
 */
import { describe, expect, it } from 'vitest'
import { planBreaches, planCorrection } from './turn-act'
import type { StoredPlan } from './turn-practice'

const plan = (action: StoredPlan['action']): StoredPlan =>
  ({ mode: 'act', action, rule: 'default', ask: null, step: null, first: null }) as unknown as StoredPlan

const R1 = 'കുട്ടികളിലെ പനിക്കും ചുമയ്ക്കും പീഡിയാട്രിക്സ് (Paediatrics) വിഭാഗത്തിലെ ഡോക്ടറെ കാണിക്കുന്നതാണ് ഉചിതം.\n\nപീഡിയാട്രിക്ക് ഡോക്ടറെ കാണുന്നതിനായി അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണോ?'
const R2 = 'എം.ആർ.ഐ (MRI) സ്കാൻ ചെയ്യുന്നതിന് ഡോക്ടറുടെ നിർദ്ദേശം നിർബന്ധമാണ്.\n\nപീഡിയാട്രിക്സ് വിഭാഗത്തിൽ കുട്ടിയെ കാണിക്കുന്നതിനായി അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
const R3 = 'ഞാൻ എസ്‌.പി ഫോർട്ട് ഹോസ്പിറ്റലിന്റെ വാട്സ്ആപ്പ് അസിസ്റ്റന്റാണ്.\n\nകുട്ടിയെ പീഡിയാട്രിക്സ് ഡോക്ടറെ കാണിക്കുന്നതിനായി അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണോ?'

describe('the same question is not asked again in the next replies', () => {
  it('catches the booking question repeated after the customer moved on', () => {
    expect(planBreaches(R2, plan('answer'), [R1])).toContain('repeat_question')
    expect(planBreaches(R3, plan('answer'), [R1, R2])).toContain('repeat_question')
  })

  it('works in English too', () => {
    const a = 'Our ENT doctors are Dr Asha and Dr Aruna. Would you like to book an appointment?'
    const b = 'Yes, parking is free. Shall I book an appointment for you?'
    expect(planBreaches(b, plan('answer'), [a])).toContain('repeat_question')
  })

  it('lets a different question through', () => {
    const asked = 'ഇവരിൽ ഏതെങ്കിലും ഡോക്ടറുടെ ഒ.പി സമയവിവരങ്ങൾ അറിയണമെന്നുണ്ടോ?'
    const next = 'കുട്ടിയുടെ പേരും വയസ്സും നൽകിയതിന് നന്ദി. ഡോക്ടറെ കാണാൻ ആഗ്രഹിക്കുന്ന തീയതി വ്യക്തമാക്കാമോ?'
    expect(planBreaches(next, plan('answer'), [asked])).not.toContain('repeat_question')
  })

  // Review 2026-12-27: step-by-step intake asks a new thing each time.
  it.each([
    ['Which doctor would you like to book with?', 'Which date would you like to book?'],
    ['Which day would you like to come?', 'What time would you like to come?'],
    ["What is the patient's age?", "What is the patient's name?"],
    ['രോഗിയുടെ വയസ്സ് പറയാമോ?', 'രോഗിയുടെ പേര് പറയാമോ?'],
  ])('a next intake question is not a repeat: %s → %s', (earlier, next) => {
    expect(planBreaches(next, plan('answer'), [earlier])).not.toContain('repeat_question')
  })

  it('only looks at the last two replies, so an offer can come back later', () => {
    expect(planBreaches(R3, plan('answer'), [R1, 'OP സമയം 9 മുതൽ 1 വരെ.', 'പാർക്കിംഗ് സൗജന്യമാണ്.'])).not.toContain('repeat_question')
  })

  it('a reply with no question is never a repeat', () => {
    expect(planBreaches('പാർക്കിംഗ് സൗജന്യമാണ്.', plan('answer'), [R1])).toEqual([])
  })

  it('does not hold up an emergency reply', () => {
    const e = 'ഉടൻ എമർജൻസി വിഭാഗവുമായി ബന്ധപ്പെടുക. എവിടെയാണ് ഇപ്പോൾ ഉള്ളത്?'
    expect(planBreaches(e, plan('emergency'), [e])).not.toContain('repeat_question')
  })

  it('the correction says to answer what was asked and drop the old question', () => {
    expect(planCorrection(['repeat_question'])).toMatch(/already asked/i)
  })
})

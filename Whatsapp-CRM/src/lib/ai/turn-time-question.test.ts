/**
 * Bug (owner, live test 27 Dec 2026): "the team will contact you" was said
 * with no "when suits you?" and no offer to arrange a call at that time
 * (SP Fort MRI price, 4:00 pm; ACSTI 1:45 / 1:58 pm). A receptionist who
 * promises a call asks when to make it. The MRI words below are real.
 */
import { describe, expect, it } from 'vitest'
import { planBreaches, planCorrection } from './turn-act'
import type { StoredPlan } from './turn-practice'

const plan = (action: StoredPlan['action']): StoredPlan =>
  ({ mode: 'act', action, rule: 'default', ask: null, step: null, first: null }) as unknown as StoredPlan

const MRI = 'എം.ആർ.ഐ (MRI) സ്കാൻ ചെയ്യുന്നതിന് ഡോക്ടറുടെ നിർദ്ദേശം നിർബന്ധമാണ്.\n\nസ്കാനിംഗിന്റെ നിരക്കുകളും മറ്റു വിവരങ്ങളും കൃത്യമായി അറിയാൻ ഞങ്ങളുടെ ടീം ബന്ധപ്പെടുന്നതാണ്.'
const MRI_THEN_BOOKING = `${MRI}\n\nപീഡിയാട്രിക്സ് വിഭാഗത്തിൽ കുട്ടിയെ കാണിക്കുന്നതിനായി അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?`

describe('a promised call asks when to make it', () => {
  it('catches a promise with no question', () => {
    expect(planBreaches(MRI, plan('answer'), [])).toEqual(['no_time_question'])
  })

  it('catches a promise whose only question is about something else', () => {
    expect(planBreaches(MRI_THEN_BOOKING, plan('answer'), [])).toEqual(['no_time_question'])
  })

  it('accepts the promise with a time question, Malayalam or English', () => {
    expect(planBreaches(`${MRI}\n\nഎപ്പോഴാണ് വിളിക്കാൻ സൗകര്യം?`, plan('answer'), [])).toEqual([])
    expect(planBreaches('A colleague will call you with the exact fee. What time suits you?', plan('answer'), [])).toEqual([])
  })

  it('accepts a promise that already names the time', () => {
    expect(planBreaches('Our team will call you tomorrow at 10:30 am.', plan('answer'), [])).toEqual([])
    expect(planBreaches('നാളെ രാവിലെ 10 മണിക്ക് ഞങ്ങളുടെ ടീം വിളിക്കുന്നതാണ്.', plan('answer'), [])).toEqual([])
  })

  it('never in an emergency, and not when saying goodbye', () => {
    expect(planBreaches('ഉടൻ എമർജൻസി വിഭാഗത്തിൽ എത്തുക. ഞങ്ങളുടെ ടീം ബന്ധപ്പെടുന്നതാണ്.', plan('emergency'), [])).toEqual([])
    expect(planBreaches('നന്ദി! ഞങ്ങളുടെ ടീം ബന്ധപ്പെടുന്നതാണ്.', plan('close'), [])).toEqual([])
  })

  // Review 2026-12-27: "free" is not a time question, "12 amazing" is not a time.
  it('an offer of a free service does not count as asking when', () => {
    expect(planBreaches('Our team will contact you. Would you like a free consultation?', plan('answer'), [])).toEqual(['no_time_question'])
    expect(planBreaches('Our team will contact you about the 12 amazing offers.', plan('answer'), [])).toEqual(['no_time_question'])
  })

  it('Manglish "10 mani" names the time', () => {
    expect(planBreaches('Naale 10 mani-kku nammude team vilikkum.', plan('answer'), [])).toEqual([])
  })

  it('a reply with no promise is untouched', () => {
    expect(planBreaches('OP സമയം രാവിലെ 9 മുതൽ 1 വരെ.', plan('answer'), [])).toEqual([])
  })

  it('the correction asks for one time question and nothing else', () => {
    expect(planCorrection(['no_time_question'])).toMatch(/when .*good time/i)
  })
})

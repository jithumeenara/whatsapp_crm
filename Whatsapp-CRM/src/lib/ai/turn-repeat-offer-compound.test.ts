/**
 * Bug (SP Fort live test, 28 Dec 2026, 10:52–10:54 am, after 9f20e975): the
 * reply asked "ഇവരിൽ ആരെയാണ് കാണേണ്ടത്, അപ്പോയിന്റ്മെന്റ് ബുക്ക്
 * ചെയ്യണമെന്നുണ്ടോ?" — a "who" and a "do you want to book?" in one
 * question. The "who" made it look like a step of a booking, so it was not
 * seen as an offer, and the canteen answer offered the booking again. A
 * question that ends by asking whether they want it is an offer, whatever
 * comes before. The Malayalam lines below are the real ones.
 */
import { describe, expect, it } from 'vitest'
import { offeredRecently } from './turn-act'

const ENT = 'ഉവ്വ്, ഇന്ന് ഇ.എൻ.ടി (ENT) വിഭാഗത്തിൽ ഡോക്ടർമാർ ലഭ്യമാണ്.\n\nDr. ASHA KUMAR — Consultant\nDr. ARUNA DAS — Consultant\n\nഇവരിൽ ആരെയാണ് കാണേണ്ടത്, അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
const CANTEEN = 'ഉവ്വ്, നമ്മുടെ SP Fort Hospital-ൽ കാന്റീൻ സൗകര്യം ലഭ്യമാണ്.\n\nഇ.എൻ.ടി (ENT) ഡോക്ടറെ കാണുന്നതിനായി ഇന്ന് അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണോ സാർ/മാഡം?'

describe('an offer is seen even with a "who/which" before it', () => {
  it.each([
    ENT,
    CANTEEN,
    'Which doctor would you like to see — shall I book an appointment?',
    'ഏത് ബാച്ചാണ് വേണ്ടത്, അഡ്മിഷൻ എടുക്കാൻ താല്പര്യമുണ്ടോ?',
    // Review: an emoji, WhatsApp bold, "??" or "Dr." at the end.
    'ഇവരിൽ ആരെയാണ് കാണേണ്ടത്, ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?😊',
    '*ഏത് ഡോക്ടറെ കാണണം, ബുക്ക് ചെയ്യണോ?*',
    'ഏത് ദിവസം വേണം, ബുക്ക് ചെയ്യണോ സാർ??',
    'Which day suits you? Would you like me to book with Dr. Anil?',
  ])('offer: %s', (reply) => {
    expect(offeredRecently([reply])).toBe(true)
  })

  it.each([
    'Which date would you like to book?',
    'ഏത് ദിവസമാണ് ബുക്ക് ചെയ്യേണ്ടത്?',
    'ബുക്ക് ചെയ്യാൻ രോഗിയുടെ പേര് പറയാമോ?',
    // Review: "when do you need it, tomorrow?" is a step, not an offer.
    'എപ്പോഴാണ് അപ്പോയിന്റ്മെന്റ് വേണ്ടത്, നാളെ ആണോ?',
  ])('a step of the booking is still not an offer: %s', (reply) => {
    expect(offeredRecently([reply])).toBe(false)
  })
})

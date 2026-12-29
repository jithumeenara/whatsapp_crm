/**
 * SP Fort live test, 28 Dec 2026 (4d472004): the reply-acts read saw the
 * earlier offer (plan.offeredBefore = true) and the reply was told not to
 * offer again — and four replies in a row still ended "…ബുക്ക് ചെയ്യണോ?".
 * The writer ignores that line. Before sending, a draft that offers the
 * next step again, unasked, has that one sentence taken out (review: never
 * half a sentence, never the answer, never an emergency reply).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const model = vi.hoisted(() => ({ text: '{}', prompts: [] as string[] }))
vi.mock('@/lib/ai/genai', () => ({
  SchemaType: { OBJECT: 'object', ARRAY: 'array', STRING: 'string', BOOLEAN: 'boolean' },
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        generateContent: async (p: string) => {
          model.prompts.push(p)
          return { response: { text: () => model.text, usageMetadata: {} } }
        },
      }
    }
  },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {}, tokensFromGemini: () => ({}) }))
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { dropSentence, readUnaskedOffer, recentTurns, REOFFER_ACTIONS, REOFFER_CORRECTION, REOFFER_KEEP_TOOLS } from './reply-acts'

const DRAFT =
  'Dr. SHIBU JOHN ന്റെ ഒ.പി സമയങ്ങൾ: ചൊവ്വ 03:30PM TO 05:30PM. ഞായറാഴ്ച ഒ.പി ലഭ്യമല്ല.\n\nചൊവ്വാഴ്ചയോ വ്യാഴാഴ്ചയോ അമ്മയ്ക്ക് അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
const OFFER = 'ചൊവ്വാഴ്ചയോ വ്യാഴാഴ്ചയോ അമ്മയ്ക്ക് അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'

beforeEach(() => {
  model.text = '{}'
  model.prompts = []
})

describe('an offer made again, unasked', () => {
  it('is found in the draft', async () => {
    model.text = JSON.stringify({ unasked_offer: OFFER })
    expect(await readUnaskedOffer({ accountId: 'a', apiKey: 'k', reply: DRAFT, customerMessage: 'Dr. Shibu John ഏതൊക്കെ ദിവസങ്ങളിലാണ് OP?', before: 'Business: ഓർത്തോ ഡോക്ടറെ ബുക്ക് ചെയ്യണോ?' })).toBe(OFFER)
    expect(model.prompts[0]).toMatch(/<before>\nBusiness: ഓർത്തോ ഡോക്ടറെ ബുക്ക് ചെയ്യണോ\?\n<\/before>/)
  })

  it('not when the customer just said yes or asked to book', async () => {
    model.text = JSON.stringify({ unasked_offer: OFFER })
    expect(await readUnaskedOffer({ accountId: 'a', apiKey: 'k', reply: DRAFT, customerMessage: 'ശരി' })).toBeNull()
    expect(await readUnaskedOffer({ accountId: 'a', apiKey: 'k', reply: DRAFT, customerMessage: 'yes' })).toBeNull()
    expect(model.prompts).toHaveLength(0)
  })

  it('a sentence not in the draft, or no answer, is no offer', async () => {
    model.text = JSON.stringify({ unasked_offer: 'Shall I book it?' })
    expect(await readUnaskedOffer({ accountId: 'a', apiKey: 'k', reply: DRAFT, customerMessage: 'x' })).toBeNull()
    model.text = 'oops'
    expect(await readUnaskedOffer({ accountId: 'a', apiKey: 'k', reply: DRAFT, customerMessage: 'x' })).toBeNull()
  })

  it('only that sentence is taken out; the answer stays word for word', () => {
    const left = dropSentence(DRAFT, OFFER)
    expect(left).toBe('Dr. SHIBU JOHN ന്റെ ഒ.പി സമയങ്ങൾ: ചൊവ്വ 03:30PM TO 05:30PM. ഞായറാഴ്ച ഒ.പി ലഭ്യമല്ല.')
    expect(dropSentence(DRAFT, 'not in it at all')).toBeNull()
    expect(dropSentence(OFFER, OFFER)).toBeNull()
  })

  it('never half a sentence, never two, never most of the reply', () => {
    expect(dropSentence(DRAFT, 'ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?')).toBeNull()
    expect(dropSentence(DRAFT, 'ഞായറാഴ്ച ഒ.പി ലഭ്യമല്ല. ചൊവ്വാഴ്ചയോ വ്യാഴാഴ്ചയോ')).toBeNull()
    const short = 'The clinic is open from 9 am to 5 pm, Monday to Saturday. Shall I book you in for Monday? Parking is free for visitors.'
    expect(dropSentence(short, 'Shall I book you in for Monday?')).toBe('The clinic is open from 9 am to 5 pm, Monday to Saturday. Parking is free for visitors.')
  })

  it('"Dr." and "Rs." end no sentence', () => {
    const r = 'Dr. Anil sees knee patients on Monday and Thursday mornings. Shall I book a slot with Dr. Anil for Monday? The fee is Rs. 300 at the counter.'
    expect(dropSentence(r, 'Shall I book a slot with Dr. Anil for Monday?')).toBe('Dr. Anil sees knee patients on Monday and Thursday mornings. The fee is Rs. 300 at the counter.')
    // A piece after "Dr." is no sentence of its own.
    expect(dropSentence(r, 'Anil for Monday?')).toBeNull()
  })

  it('"ഡോ." (Dr. in Malayalam) ends no sentence either — SP Fort live 29 Dec (f95045dc)', () => {
    // The offer came back: its sentence holds "ഡോ. ഷിബു", read as two sentences, so nothing was cut.
    const offer = 'വ്യാഴാഴ്ച ഡോ. ഷിബു ജോണിനെ കാണാൻ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
    const answer = 'അതെ, വീൽചെയർ സൗകര്യം ലഭ്യമാണ്. പ്രധാന കവാടത്തിൽ എത്തുമ്പോൾ റിസപ്ഷനിൽ ചോദിച്ചാൽ മതി, അവർ സഹായിക്കും.'
    expect(dropSentence(`${answer}\n\n${offer}`, offer)).toBe(answer)
    // Still one sentence only: a piece after "ഡോ." is not cut.
    expect(dropSentence(`${answer}\n\n${offer}`, 'ഷിബു ജോണിനെ കാണാൻ അപ്പോയിന്റ്മെന്റ് ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?')).toBeNull()
  })

  it('a line taken out of a list leaves no blank line behind', () => {
    const r = 'Our courses:\n- Welding, 3 months\n- Fitter, 6 months\n\nShall I enrol you for the January batch?\n\nClasses run Monday to Friday, 9 am to 4 pm.'
    expect(dropSentence(r, 'Shall I enrol you for the January batch?')).toBe('Our courses:\n- Welding, 3 months\n- Fitter, 6 months\n\nClasses run Monday to Friday, 9 am to 4 pm.')
  })

  it('a paragraph taken out keeps the sentence before it closed', () => {
    const r = 'We are open Monday to Saturday.\n\nShall I book you in for Monday?\n\nParking is free for visitors.'
    expect(dropSentence(r, 'Shall I book you in for Monday?')).toBe('We are open Monday to Saturday.\n\nParking is free for visitors.')
    const q = 'Is it for you or your mother?\n\nShall I book you in for Monday?\nParking is free for visitors.'
    expect(dropSentence(q, 'Shall I book you in for Monday?')).toBe('Is it for you or your mother?\nParking is free for visitors.')
  })

  it('a "No." answer is no abbreviation; "No. 5" is', () => {
    const r = 'Sunday OP is closed for this doctor, sorry about that.\nNo. Shall I book you for Monday instead?'
    expect(dropSentence(r, 'No. Shall I book you for Monday instead?')).toBeNull()
    const n = 'The clinic is in Room No. 5 on the first floor, near the lift. Shall I book Monday for you? Parking is free.'
    expect(dropSentence(n, 'Shall I book Monday for you?')).toBe('The clinic is in Room No. 5 on the first floor, near the lift. Parking is free.')
  })

  it('no stray space starts the next line', () => {
    const r = 'The fee is Rs. 200, paid at the counter after.\nShall I book you in? Parking is free for all visitors.'
    expect(dropSentence(r, 'Shall I book you in?')).toBe('The fee is Rs. 200, paid at the counter after.\nParking is free for all visitors.')
  })

  it('the turns before this message, without this message twice', () => {
    const h = [
      { role: 'user' as const, text: 'hi' },
      { role: 'model' as const, text: 'Shall I book?' },
      { role: 'user' as const, text: 'fees?' },
    ]
    expect(recentTurns(h, 'fees?')).toBe('Customer: hi\nBusiness: Shall I book?')
    // The chatbot path's history has no current message: nothing is dropped.
    expect(recentTurns(h.slice(0, 2), 'fees?')).toBe('Customer: hi\nBusiness: Shall I book?')
  })

  it('only plain answers lose a repeated offer — never an emergency or the plan\'s own question', () => {
    expect([...REOFFER_ACTIONS].sort()).toEqual(['answer', 'offer_step'])
  })

  it('after a look at their own booking, order or registration, the next step is kept (review 2026-12-29)', () => {
    // "Saved, but your age is missing — could you share it?" must never go.
    expect([...REOFFER_KEEP_TOOLS].sort()).toEqual(['check_availability', 'my_appointments', 'my_orders', 'my_registrations', 'registration_forms'])
  })

  it('the note for a later rewrite names no industry', () => {
    expect(REOFFER_CORRECTION).toMatch(/already offered/)
    expect(REOFFER_CORRECTION).not.toMatch(/doctor|hospital|course|patient/i)
  })

  it('the customer pipeline takes it out before sending, never mid-booking', () => {
    const src = readFileSync(join(__dirname, 'customer-pipeline.ts'), 'utf8')
    // Review 2026-12-28: "yes" → "name and age?" → "Ramesh 65" → "shall I confirm?" must stay.
    expect(src).toMatch(/turnPlan\?\.offeredBefore && turnPlan\.intent !== 'wants_action' && REOFFER_ACTIONS\.has\(turnPlan\.action\)/)
    expect(src).toMatch(/before: recentTurns\(history, args\.customerMessage\)/)
    // The claim rewrite, told not to, may write the offer again: it goes again.
    expect(src).toMatch(/dropSentence\(written, reofferSentence\)/)
    // Owner OK 2026-12-29: a tool that only read (SP Fort live: search_records
    // for the doctor's details) no longer stops it — one sentence goes, the tool's
    // answer stays. A tool that booked or saved, or a slot check, still does.
    expect(src).toMatch(/!changedSomething\(generated\.toolsUsed\) && !generated\.toolsUsed\.some\(\(t\) => REOFFER_KEEP_TOOLS\.has\(t\)\)/)
    expect(src).not.toMatch(/\(generated\.toolsUsed\?\.length \?\? 0\) === 0/)
    expect(src).toMatch(/!args\.formSubmission && !args\.image/)
    expect(src).toMatch(/const left = sentence \? dropSentence\(draft, sentence\) : null/)
    expect(src).not.toMatch(/regenerateReply\(REOFFER_CORRECTION\)/)
  })
})

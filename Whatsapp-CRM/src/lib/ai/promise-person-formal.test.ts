import { describe, it, expect } from 'vitest'
import { promisesPerson } from './promise-person'

// Bug (Hospital, 2026-12-19): the chatbot's AI step listed the orthopaedic
// doctors and ended with "ഞങ്ങളുടെ ടീമിൽ നിന്നുള്ള ഒരു പ്രതിനിധി ഉടൻ തന്നെ
// നിങ്ങളെ ബന്ധപ്പെടുന്നതായിരിക്കും" — a promise that somebody will contact
// the patient. The formal "-ുന്നതായിരിക്കും / -ുന്നതാണ്" future was not
// recognised, so nobody on the team was alerted and the promise was not kept.
// Customers in Manglish get the same promise in Latin letters.

describe('promisesPerson — formal Malayalam and Manglish', () => {
  it.each([
    'ഞങ്ങളുടെ ടീമിൽ നിന്നുള്ള ഒരു പ്രതിനിധി ഉടൻ തന്നെ നിങ്ങളെ ബന്ധപ്പെടുന്നതായിരിക്കും.',
    'ഞങ്ങളുടെ സ്റ്റാഫ് നിങ്ങളെ ബന്ധപ്പെടുന്നതാണ്.',
    'ഒരു സഹപ്രവർത്തകൻ നിങ്ങളെ തിരിച്ചു വിളിക്കുന്നതായിരിക്കും.',
    'ഞങ്ങൾ നാളെ വിളിക്കുന്നതാണ്.',
    'ടീം ഉടൻ മറുപടി നൽകുന്നതായിരിക്കും.',
    'Njangalude team ningale udane bandhappedum.',
    'Oru staff ningale vilikkum.',
    'Team member ningale contact cheyyum.',
    'Njangal call cheyyum, ok?',
  ])('spots: %s', (text) => {
    expect(promisesPerson(text)).toBe(true)
  })

  it.each([
    'കൂടുതൽ വിവരങ്ങൾക്ക് നിങ്ങൾക്ക് ഞങ്ങളെ ബന്ധപ്പെടാം.',
    'ഈ നമ്പറിൽ വിളിക്കാവുന്നതാണ്.',
    'ഡോക്ടറെ കാണാൻ വിളിക്കുമ്പോൾ ഈ നമ്പർ പറയുക.',
    'Ee numberil vilikkam.',
    'Vilikkumbol OP number parayuka.',
  ])('ignores: %s', (text) => {
    expect(promisesPerson(text)).toBe(false)
  })
})

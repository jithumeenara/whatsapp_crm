import { describe, it, expect } from 'vitest'
import { promisesPerson } from './promise-person'

// Bug (Hospital, real chat, 2026-12-19, found by WEBb): after taking the
// patient's name and number for a same-day appointment the AI ended with
// "…ഞങ്ങളുടെ Hospital Team-ലേക്ക് വിവരങ്ങൾ കൈമാറാം." — it handed the
// details to the team in words, so the team owes a follow-up, but the
// Malayalam "hand over to the team" wording was not recognised and nobody
// was alerted. Any business: "passed to the team" is a promise.

describe('promisesPerson — "passed to the team" in Malayalam and Manglish', () => {
  it.each([
    'ജനറൽ മെഡിസിൻ വിഭാഗത്തിലെ Appointment ലഭ്യത പരിശോധിച്ച് ഉറപ്പാക്കാൻ ഞങ്ങളുടെ Hospital Team-ലേക്ക് വിവരങ്ങൾ കൈമാറാം.',
    'ഈ വിവരങ്ങൾ ഞാൻ ടീമിന് കൈമാറിയിട്ടുണ്ട്.',
    'നിങ്ങളുടെ വിവരങ്ങൾ ഞങ്ങളുടെ ടീമിലേക്ക് കൈമാറുന്നതാണ്.',
    'വിവരങ്ങൾ ടീമിനെ അറിയിക്കാം.',
    'Details njangalude team-nu kaimaaram.',
  ])('spots: %s', (text) => {
    expect(promisesPerson(text)).toBe(true)
  })

  it.each([
    'Appointment ക്രമീകരിക്കാൻ ഞാൻ സഹായിക്കാം.',
    'പൂരിപ്പിച്ച ഫോം ഞങ്ങൾക്ക് കൈമാറാം.',
    'ഞങ്ങളുടെ ടീമിൽ 10 ഡോക്ടർമാരുണ്ട്.',
  ])('ignores: %s', (text) => {
    expect(promisesPerson(text)).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { promisesPerson } from './promise-person'
import { planBreaches } from './turn-act'
import type { StoredPlan } from './turn-practice'

// Bug (SP Fort, Jikku, 2026-12-27): "ഹോസ്പിറ്റൽ കാന്റീൻ സൗകര്യത്തെക്കുറിച്ചുള്ള
// കൃത്യമായ വിവരങ്ങൾ ഞങ്ങളുടെ ടീമുമായി തറപ്പിച്ച് ചോദിച്ച്
// വ്യക്തമാക്കിത്തരാം." promises the answer later ("we'll ask the team and
// tell you"), but it was not seen as a promise: no alert, no follow-up,
// and nobody would have told the customer.

describe('promisesPerson: "I will check with the team and tell you"', () => {
  it.each([
    'ഹോസ്പിറ്റൽ കാന്റീൻ സൗകര്യത്തെക്കുറിച്ചുള്ള കൃത്യമായ വിവരങ്ങൾ ഞങ്ങളുടെ ടീമുമായി തറപ്പിച്ച് ചോദിച്ച് വ്യക്തമാക്കിത്തരാം.',
    'ഞങ്ങളുടെ ടീമിനോട് ചോദിച്ച് അറിയിച്ചുതരാം.',
    'ടീമുമായി ഉറപ്പിച്ച് പറഞ്ഞുതരാം.',
    "I'll check with our team and let you know.",
    'Let me confirm with the staff and get back to you.',
  ])('spots: %s', (text) => {
    expect(promisesPerson(text)).toBe(true)
  })

  it.each([
    'നിങ്ങൾക്ക് ടീമുമായി ചോദിക്കാം.',
    'Please check with the reception and let us know.',
    'I can tell you the OP timings now.',
    'ഞാൻ ഒ.പി സമയം പറഞ്ഞുതരാം.',
    // Review: the assistant telling them itself.
    'ഡോക്ടർമാരുടെ ടീമിനെക്കുറിച്ച് ഞാൻ പറഞ്ഞുതരാം:',
    'ഞങ്ങളുടെ ടീമിന്റെ വിവരങ്ങൾ താഴെ വ്യക്തമാക്കിത്തരാം:',
    'സ്റ്റാഫ് നഴ്സ് ഒഴിവുകളെക്കുറിച്ചുള്ള വിവരങ്ങൾ ഞാൻ പറഞ്ഞുതരാം.',
    'Steam inhalation എങ്ങനെ ചെയ്യണമെന്ന് പറഞ്ഞുതരാം.',
  ])('ignores: %s', (text) => {
    expect(promisesPerson(text)).toBe(false)
  })
})

// Review: an answer owed later is not a call, so it is not rewritten to ask
// "when shall we call you?" (it still alerts the team: promisesPerson).
it('a later answer does not force a when-to-call question', () => {
  const plan = { mode: 'act', action: 'answer', rule: 'default', ask: null, step: null, first: null } as unknown as StoredPlan
  expect(planBreaches("I'll check with the doctor and let you know.", plan, [])).toEqual([])
  expect(planBreaches('ടീമുമായി ചോദിച്ച് അറിയിച്ചുതരാം.', plan, [])).toEqual([])
})

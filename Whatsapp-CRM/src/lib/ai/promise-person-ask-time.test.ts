import { describe, it, expect } from 'vitest'
import { promisesPerson } from './promise-person'
import { planBreaches } from './turn-act'
import type { StoredPlan } from './turn-practice'

// Bug (SP Fort, 2026-12-27): the reply asked "when should our representative
// call you?" ("…താങ്കളെ ഞങ്ങളുടെ പ്രതിനിധി ഫോണിൽ ബന്ധപ്പെട്ട്… സമയവും
// ഏതാണെന്ന് വ്യക്തമാക്കാമോ?"). Asking when to call the customer is a promise
// that someone will call, but it was not seen as one: no alert and no
// follow-up were made, so nobody would have called.

describe('promisesPerson: asking when to call the customer', () => {
  it.each([
    // The live Hospital reply, word for word (its last two sentences).
    'കൃത്യമായ നിരക്ക് വിവരങ്ങൾ ഞങ്ങളുടെ ടീമുമായി തത്തുല്യമായി പരിശോധിച്ച് അറിയിക്കേണ്ടതുണ്ട്. താങ്കളെ ഞങ്ങളുടെ പ്രതിനിധി ഫോണിൽ ബന്ധപ്പെട്ട് വിവരങ്ങൾ നൽകേണ്ട തീയതിയും സമയവും ഏതാണെന്ന് വ്യക്തമാക്കാമോ?',
    'When is a good time for our representative to call you?',
    'What time should we call you?',
    'Which time suits you for a call from our team? When can we reach you?',
    'താങ്കളെ എപ്പോഴാണ് വിളിക്കേണ്ടത്?',
    'Ningale eppozha vilikkendathu?',
    // Review: "Dr." is not the end of the question.
    'When is a good time for Dr. Asha to call you?',
  ])('spots: %s', (text) => {
    expect(promisesPerson(text)).toBe(true)
  })

  it.each([
    'When can you visit the hospital?',
    'When would you like to call us?',
    'What time suits you for the appointment?',
    'ഞങ്ങളെ എപ്പോൾ വേണമെങ്കിലും വിളിക്കാം.',
    'എപ്പോഴാണ് ഡോക്ടറെ കാണാൻ താങ്കൾക്ക് സൗകര്യം?',
    'You can call us any time between 9 am and 5 pm.',
    // Review: the words were in one question but nobody promised a call.
    'When you reach the hospital, could you show this message at reception?',
    'What time do you reach Kochi?',
    'When can you call the reception to confirm?',
    'Could you contact the pharmacy when you arrive?',
    'When you are free, can you call 0471 123456?',
    'ചികിത്സയുമായി ബന്ധപ്പെട്ട് നിങ്ങളെ സഹായിക്കാൻ സന്തോഷമുണ്ട്, എപ്പോഴാണ് വരാൻ സൗകര്യം?',
    // An offer waiting for a yes is not a promise yet.
    'Shall our team call you when the report is ready?',
  ])('ignores: %s', (text) => {
    expect(promisesPerson(text)).toBe(false)
  })
})

const plan = { mode: 'act', action: 'answer', rule: 'default', ask: null, step: null, first: null } as unknown as StoredPlan

describe('a reply that already asks when to call is not rewritten', () => {
  it.each(['What is the best time to call you?', 'What is a suitable time to call you?', 'When is a good time for our representative to call you?'])('%s', (reply) => {
    expect(planBreaches(reply, plan, [])).toEqual([])
  })
})

it('a very long reply with no punctuation is checked quickly', () => {
  const started = Date.now()
  promisesPerson('a '.repeat(50_000))
  expect(Date.now() - started).toBeLessThan(200)
})

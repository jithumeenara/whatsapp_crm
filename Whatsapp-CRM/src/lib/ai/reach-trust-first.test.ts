import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { numberAskAllowed, socialReachInstruction } from './reach-instruction'

/**
 * Human-like AI plan, 1b item 5 (owner, 2026-12-13): trust first, then the
 * number. On Instagram and Messenger the AI asked for a WhatsApp number in
 * its very first reply, before it had helped at all. Enforced in code, not
 * only in the prompt: the "ask for the number" lines are given to the model
 * only after two good answers, or when the customer asks for something to be
 * done (a call, a booking, a registration) — and never again once asked.
 */

type Turn = { role: 'user' | 'model'; text: string }
const ASK = /ask once for their WhatsApp number/

describe('when the number may be asked', () => {
  it('never in the first reply, even to "what are the fees?"', () => {
    expect(numberAskAllowed({ history: [{ role: 'user', text: 'what are the fees?' }], customerMessage: 'what are the fees?' })).toBe(false)
  })

  it('after two answers, when they show interest', () => {
    const history: Turn[] = [
      { role: 'user', text: 'hi' },
      { role: 'model', text: 'Hello! How can I help?' },
      { role: 'user', text: 'which courses do you have?' },
      { role: 'model', text: 'We have the Safety course and the First Aid course.' },
      { role: 'user', text: 'fees for the safety course?' },
    ]
    expect(numberAskAllowed({ history, customerMessage: 'fees for the safety course?' })).toBe(true)
  })

  it.each([
    'Please call me',
    'can you call me back tomorrow',
    'I want to book an appointment',
    'how do I register?',
    'admission venam',
    'enne vilikkamo',
    'എന്നെ ഒന്ന് വിളിക്കാമോ',
    'ബുക്ക് ചെയ്യണം',
    'രജിസ്റ്റർ ചെയ്യാൻ',
  ])('at once when they ask for something to be done: %s', (msg) => {
    expect(numberAskAllowed({ history: [{ role: 'user', text: msg }], customerMessage: msg })).toBe(true)
  })

  it('never again unprompted after it was asked (they declined or ignored it)', () => {
    const history: Turn[] = [
      { role: 'user', text: 'courses?' },
      { role: 'model', text: 'We have two courses.' },
      { role: 'user', text: 'fees?' },
      { role: 'model', text: 'It is Rs 5000. Could you share your WhatsApp number so the team can follow up?' },
      { role: 'user', text: 'no thanks' },
      { role: 'model', text: 'No problem.' },
      { role: 'user', text: 'any discount?' },
    ]
    expect(numberAskAllowed({ history, customerMessage: 'any discount?' })).toBe(false)
    // Unless they now ask to be called: that needs the number.
    expect(numberAskAllowed({ history, customerMessage: 'ok please call me' })).toBe(true)
  })

  it('a Malayalam ask counts as asked too', () => {
    const history: Turn[] = [
      { role: 'model', text: 'ശരി.' },
      { role: 'model', text: 'നിങ്ങളുടെ വാട്സ്ആപ്പ് നമ്പർ തരാമോ?' },
      { role: 'user', text: 'fees?' },
    ]
    expect(numberAskAllowed({ history, customerMessage: 'fees?' })).toBe(false)
  })
})

describe('the Instagram / Messenger note', () => {
  it('carries the ask only when allowed, and otherwise says not to ask', () => {
    expect(socialReachInstruction('instagram', null, { ask: true })).toMatch(ASK)
    const quiet = socialReachInstruction('instagram', null, { ask: false })
    expect(quiet).not.toMatch(ASK)
    expect(quiet).toMatch(/Do not ask for their phone or WhatsApp number in this reply/)
  })

  it('the turn decides it from the conversation, in code', () => {
    const pipeline = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/customer-pipeline.ts'), 'utf8')
    expect(pipeline).toMatch(/const numberAsk = numberAskAllowed\(\{ history, customerMessage: args\.customerMessage \}\)/)
    expect(pipeline).toMatch(/anonymousVisitor: anonymousVisitor && !args\.noSideEffects,\s*numberAsk,/)
  })
})

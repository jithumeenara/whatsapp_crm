import { describe, expect, it } from 'vitest'
import { shouldSkipRetrieval, isReplyToAssistant } from './small-talk'

/**
 * The history the pipeline receives already holds the message being
 * answered as its last turn (the webhook saves it before the reply runs).
 * So "what did we say last" is the model turn before the customer's trailing
 * message(s), not the last turn of the list.
 */
const asked = { role: 'model' as const, text: 'Shall I book it for you?' }
const stated = { role: 'model' as const, text: 'The batch starts on Monday.' }

describe('small talk: an "ok" after our own question, with the real history order', () => {
  it('still searches when the history ends with the current "ok" right after our question', () => {
    const history = [{ role: 'user' as const, text: 'fees?' }, asked, { role: 'user' as const, text: 'ok' }]
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history })).toBe(false)
  })

  it('also when the customer sent two messages in a row after our question', () => {
    const history = [asked, { role: 'user' as const, text: 'sheri' }, { role: 'user' as const, text: 'ok' }]
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history })).toBe(false)
  })

  it('skips an "ok" after a statement of ours, and a greeting first thing', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history: [stated, { role: 'user' as const, text: 'ok' }] })).toBe(true)
    expect(shouldSkipRetrieval({ customerMessage: 'hi', history: [{ role: 'user' as const, text: 'hi' }] })).toBe(true)
  })

  it('thanks and goodbye still skip after a question of ours', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'thanks', history: [asked, { role: 'user' as const, text: 'thanks' }] })).toBe(true)
  })
})

describe('isReplyToAssistant (the confidence rule: a short reply to a question of ours is an answer)', () => {
  it('is true when our message came before the customer\'s trailing message', () => {
    expect(isReplyToAssistant([stated, { role: 'user', text: 'yes' }])).toBe(true)
    expect(isReplyToAssistant([stated])).toBe(true)
  })
  it('is false for a first message, or when only the customer has spoken', () => {
    expect(isReplyToAssistant([])).toBe(false)
    expect(isReplyToAssistant([{ role: 'user', text: 'hi' }])).toBe(false)
    expect(isReplyToAssistant([{ role: 'user', text: 'hi' }, { role: 'user', text: 'anyone?' }])).toBe(false)
  })
})

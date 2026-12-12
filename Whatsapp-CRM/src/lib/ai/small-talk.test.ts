import { describe, expect, it } from 'vitest'
import { isSmallTalk, shouldSkipRetrieval } from './small-talk'

describe('isSmallTalk — only clear greetings, thanks, acknowledgements and goodbyes skip the knowledge search', () => {
  it.each([
    'hi',
    'Hi!',
    'hello',
    'Hello.',
    'hey',
    'hii',
    'hello sir',
    'namaskaram',
    'Namaskaram!',
    'നമസ്കാരം',
    'നമസ്തേ',
    'ഹായ്',
    'good morning',
    'Good evening 🙏',
    'thanks',
    'Thank you',
    'thank you so much',
    'thanks a lot',
    'nanni',
    'നന്ദി',
    'ok',
    'OK',
    'okay',
    'ok thanks',
    'sheri',
    'ശരി',
    'ശരി നന്ദി',
    '👍',
    '🙏',
    '👍🙏',
    'bye',
    'bye bye',
    'goodbye',
    '  hi  ',
    'ok, thank you!',
  ])('skips for %j', (text) => {
    expect(isSmallTalk(text)).toBe(true)
  })

  it.each([
    'hi, what is the fee?',
    'hello what are the course fees',
    'ok what about the fee',
    'thanks, when does the batch start',
    'fees?',
    'hi?',
    'ok?',
    'what is the fee',
    'hello 9876543210',
    'ok 2',
    'price',
    'ഫീസ് എത്ര',
    'ഫീസ് എത്രയാണ്?',
    'yes',
    'no',
    'please send the brochure',
    'not ok',
    'thanks but this is not working',
    'hi there how are you doing today',
    'ok sheri hi thanks bye',
    '😡',
    '',
    '   ',
    '!!!',
  ])('still searches for %j', (text) => {
    expect(isSmallTalk(text)).toBe(false)
  })

  it('an acknowledgement answering a question we just asked still searches (it carries the subject)', () => {
    expect(isSmallTalk('ok', { assistantAskedQuestion: true })).toBe(false)
    expect(isSmallTalk('sheri', { assistantAskedQuestion: true })).toBe(false)
    expect(isSmallTalk('👍', { assistantAskedQuestion: true })).toBe(false)
  })

  it('greetings, thanks and goodbyes skip even after a question of ours', () => {
    expect(isSmallTalk('thanks', { assistantAskedQuestion: true })).toBe(true)
    expect(isSmallTalk('bye', { assistantAskedQuestion: true })).toBe(true)
    expect(isSmallTalk('hi', { assistantAskedQuestion: true })).toBe(true)
  })
})

describe('shouldSkipRetrieval', () => {
  it('skips a plain greeting', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'hello' })).toBe(true)
  })
  it('never skips a submitted form or an image turn', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'ok', formSubmission: true })).toBe(false)
    expect(shouldSkipRetrieval({ customerMessage: 'hi', hasImage: true })).toBe(false)
  })
  it('an "ok" after our question searches; after our statement it skips', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history: [{ role: 'model', text: 'Shall I book it for you?' }] })).toBe(false)
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history: [{ role: 'model', text: 'The batch starts on Monday.' }] })).toBe(true)
    expect(shouldSkipRetrieval({ customerMessage: 'ok', history: [{ role: 'user', text: 'hi' }] })).toBe(true)
  })
  it('a real question never skips', () => {
    expect(shouldSkipRetrieval({ customerMessage: 'hi, what is the fee?' })).toBe(false)
  })
})

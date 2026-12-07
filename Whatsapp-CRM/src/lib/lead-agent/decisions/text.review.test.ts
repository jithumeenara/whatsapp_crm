import { describe, expect, it } from 'vitest'
import { detectHandoverLanguage } from './text'

// Review fix (accuracy #7): "sir" and "undo" are ordinary English; one marker is not enough.
describe('Manglish detection is not fooled by plain English', () => {
  it('"sir" alone does not make an English message Manglish', () => {
    expect(detectHandoverLanguage(['Thank you sir, please confirm the booking'])).toBe('en')
  })
  it('"undo" alone does not make an English message Manglish', () => {
    expect(detectHandoverLanguage(['Can you undo the last change?'])).toBe('en')
  })
  it('a single real marker is not enough, two are', () => {
    expect(detectHandoverLanguage(['what is the fee, entha'])).toBe('en')
    expect(detectHandoverLanguage(['fee ethra aanu'])).toBe('manglish')
  })
})

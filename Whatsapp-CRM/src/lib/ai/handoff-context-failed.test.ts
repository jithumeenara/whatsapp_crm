import { describe, expect, it } from 'vitest'
import { buildHandoffNote } from './handoff-context'

/**
 * Bug (Hospital, 2026-12-07): the Gemini free tier hit its 20-a-day limit
 * (429 RESOURCE_EXHAUSTED) and every chat was handed over with the note
 * "The assistant was not confident enough to answer" — retrieval 0.79, no
 * penalties. Staff (and we) looked for a knowledge problem that did not
 * exist. A failed generation must say so, in plain words.
 */
const QUOTA =
  '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent: [429 RESOURCE_EXHAUSTED] You exceeded your current quota … Generate content requests per day limit exceeded on Free Tier.'

describe('a handover because the AI could not reply', () => {
  it('says the AI service failed, not that it was unsure', () => {
    const note = buildHandoffNote({ reason: 'generation_failed', customerMessage: 'Monday ortho doctor undo?', error: QUOTA })
    expect(note.split('\n')[0]).toMatch(/could not generate a reply/i)
    expect(note).not.toMatch(/not confident/i)
  })

  it('names a usage limit in plain words and keeps the raw provider text out', () => {
    const note = buildHandoffNote({ reason: 'generation_failed', customerMessage: 'x', error: QUOTA })
    expect(note).toMatch(/usage limit/i)
    expect(note).toMatch(/billing/i)
    expect(note).not.toContain('generativelanguage.googleapis.com')
  })

  it('a busy or slow service is named as such', () => {
    expect(buildHandoffNote({ reason: 'generation_failed', customerMessage: 'x', error: '[503 UNAVAILABLE] high demand' })).toMatch(/busy/i)
    expect(buildHandoffNote({ reason: 'generation_failed', customerMessage: 'x', error: '[504 DEADLINE_EXCEEDED]' })).toMatch(/too long/i)
  })
})

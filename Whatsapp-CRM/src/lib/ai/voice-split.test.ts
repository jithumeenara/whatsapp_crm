import { describe, expect, it } from 'vitest'
import { splitForVoice } from './voice-split'

/**
 * Owner's request (Hospital, 2026-12-12): a voice question got a voice note
 * reading a whole doctor list with seven days of timings — nobody can follow
 * that by ear, and every spoken character costs. The voice note says one or
 * two sentences; the rest goes as text. No second AI call. Any language.
 */
describe('splitForVoice', () => {
  it('a short answer is spoken whole, with no text after it', () => {
    const out = splitForVoice('Dr. Sasikumar is in on Wednesday and Friday afternoons. Shall I book a time?', 200)
    expect(out.spoken).toBe('Dr. Sasikumar is in on Wednesday and Friday afternoons. Shall I book a time?')
    expect(out.sendText).toBe(false)
  })

  it('a list: only the lead line is spoken, the whole reply goes as text', () => {
    const reply = 'യൂറോളജി വിഭാഗത്തിലെ ഡോക്ടർമാർ ഇവരാണ്:\n\n- *Dr. N.P Sasikumar*\n- *Dr. Rahul*\n\nഏത് ഡോക്ടറെയാണ് കാണേണ്ടത്?'
    const out = splitForVoice(reply, 200)
    expect(out.spoken).toContain('യൂറോളജി വിഭാഗത്തിലെ ഡോക്ടർമാർ ഇവരാണ്')
    expect(out.spoken).not.toContain('Sasikumar')
    expect(out.spoken).toMatch(/മെസ്സേജ/) // "the details are in the message", in their language
    expect(out.sendText).toBe(true)
  })

  it('long prose: at most two sentences are spoken', () => {
    const reply = 'One. Two. Three is longer and would take a while to say out loud. Four.'
    const out = splitForVoice(reply, 200)
    expect(out.spoken.startsWith('One. Two.')).toBe(true)
    expect(out.spoken).not.toContain('Three')
    expect(out.sendText).toBe(true)
  })

  it('never speaks more than the limit, even for one long sentence', () => {
    const out = splitForVoice(`${'word '.repeat(100).trim()}.`, 120)
    expect(out.spoken.length).toBeLessThanOrEqual(120 + 60) // + the short "details in the message" line
    expect(out.sendText).toBe(true)
  })

  it('an English reply gets the English pointer', () => {
    const out = splitForVoice('Here are the doctors:\n- *Dr. A*\n- *Dr. B*', 200)
    expect(out.spoken).toMatch(/message/i)
  })
})

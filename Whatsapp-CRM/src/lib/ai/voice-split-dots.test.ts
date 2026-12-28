import { describe, expect, it } from 'vitest'
import { splitForVoice } from './voice-split'

// Bug (SP Fort, Jikku, 2026-12-27): the voice note said "പി ലഭ്യമായിരിക്കില്ല.
// പി ലഭ്യമാണ്." A dot inside a word ("ഒ.പി" = OP) dropped everything before
// it, so the customer heard half-words. The replies below are the real ones.

describe('splitForVoice keeps words that have a dot inside', () => {
  it('ENT reply: says the whole first sentence, not "പി…"', () => {
    const reply = 'ഇന്ന് (ഞായർ) ഇഎൻടി വിഭാഗത്തിൽ ഒ.പി ലഭ്യമായിരിക്കില്ല. നാളെ (തിങ്കൾ) ഒ.പി ലഭ്യമാണ്.\n\nഇഎൻടി ഡോക്ടർമാർ:\n- *Dr. ASHA KUMAR* — Consultant\n- *Dr. ARUNA DAS* — Consultant\n\nഇവരുടെ ഒ.പി സമയങ്ങളും കൂടുതൽ വിവരങ്ങളും അറിയണമെന്നുണ്ടോ?'
    const { spoken } = splitForVoice(reply, 220)
    expect(spoken).toContain('ഇന്ന് (ഞായർ) ഇഎൻടി വിഭാഗത്തിൽ ഒ.പി ലഭ്യമായിരിക്കില്ല.')
    expect(spoken).toContain('നാളെ (തിങ്കൾ) ഒ.പി ലഭ്യമാണ്.')
  })

  it('Ortho reply: the time sentence is not cut to "പി സമയം"', () => {
    const reply = 'നാളെ (തിങ്കൾ) വൈകുന്നേരം ഓർത്തോപീഡിക്സ് വിഭാഗത്തിൽ *Dr. ABHIJITH C ANIL* (Consultant) ലഭ്യമാണ്. വൈകുന്നേരം 04:00 PM മുതൽ 05:00 PM വരെയാണ് അദ്ദേഹത്തിന്റെ ഒ.പി സമയം.\n\nനിങ്ങൾക്ക് കൺസൾട്ടേഷൻ ബുക്ക് ചെയ്യണമെന്നുണ്ടോ?'
    const { spoken } = splitForVoice(reply, 400)
    expect(spoken).toContain('വൈകുന്നേരം 04:00 PM മുതൽ 05:00 PM വരെയാണ് അദ്ദേഹത്തിന്റെ ഒ.പി സമയം.')
  })

  // Review: two marks with no space after them dropped text too.
  it.each([
    ['Hmm..ok, Dr Asha is free tomorrow.', 'Hmm..ok, Dr Asha is free tomorrow.'],
    ['Really?!😊 Dr Asha sits on Monday.', 'Really?!😊 Dr Asha sits on Monday.'],
  ])('keeps every word: %s', (reply, said) => {
    expect(splitForVoice(reply, 220).spoken).toBe(said)
  })

  it('a long reply is split quickly', () => {
    const started = Date.now()
    splitForVoice('a '.repeat(50_000), 220)
    expect(Date.now() - started).toBeLessThan(200)
  })

  it('English: "e.g." and "3.5" stay inside their sentence', () => {
    const { spoken } = splitForVoice('The fee is Rs 3.5 lakh, e.g. for the full course. Classes start Monday.', 220)
    expect(spoken).toBe('The fee is Rs 3.5 lakh, e.g. for the full course. Classes start Monday.')
  })
})

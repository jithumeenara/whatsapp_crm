import { describe, expect, it } from 'vitest'
import { asciiDigits, looksPersonal, maskForDisplay, maskPersonalData, nameWords } from './mask'
import { maskedPair, parseDrafts, pairsFromMessages, suggestionPrompt } from './suggestions'

describe('maskPersonalData', () => {
  it('removes phone numbers, e-mails and links', () => {
    const out = maskPersonalData('Call +91 98765 43210 or mail rahul@example.com, see https://x.example/p?id=9')
    expect(out).not.toMatch(/9876|rahul|example/)
    expect(out).toContain('[phone]')
    expect(out).toContain('[email]')
    expect(out).toContain('[link]')
  })

  it('removes names, whole words only', () => {
    const names = nameWords('Rahul Menon', 'Asha')
    const out = maskPersonalData('Hi Rahul, Asha here. Menonwood is a place.', names)
    expect(out).toBe('Hi [name], [name] here. Menonwood is a place.')
  })

  it('masks long id numbers (Aadhaar, card)', () => {
    const out = maskPersonalData('Aadhaar 2345 6789 0123 and card 4111 1111 1111 1111')
    expect(out).not.toMatch(/2345 6789|4111 1111 1111/)
  })

  it('hides an amount in a sentence about one person, keeps a general price', () => {
    const out = maskPersonalData('Your payment of Rs 5,000 was received. The course fee is Rs 10,400.')
    expect(out).toContain('[amount]')
    expect(out).not.toContain('5,000')
    expect(out).toContain('10,400')
  })

  it('does not treat a short number, a time or a room as a phone', () => {
    const out = maskPersonalData('Classes start at 10:30, room 204, batch 2027')
    expect(out).toBe('Classes start at 10:30, room 204, batch 2027')
  })
})

// Changed on purpose (this file is part of the uncommitted batch): a date
// such as 12/01/2027 used to be kept as "knowledge"; for a hospital it can
// be a date of birth, so every numeric date is masked now.
describe('dates', () => {
  it('masks numeric dates in the usual separators, not eight digits taken for a phone', () => {
    expect(maskPersonalData('Born 12/01/1990')).toBe('Born [date]')
    expect(maskPersonalData('DOB 03-04-90 and 5.6.2027')).toBe('DOB [date] and [date]')
    expect(maskPersonalData('on 12-01-2027.')).toBe('on [date].')
    expect(maskPersonalData('Classes start on 12/01/2027 at 10:30')).toBe('Classes start on [date] at 10:30')
  })
  it('leaves a longer number alone', () => {
    expect(maskPersonalData('Order 1234-56-7890123')).not.toContain('[date]')
  })
})

describe('one-time codes and PINs', () => {
  it('masks 4 to 6 digits next to otp, code or pin, in either order', () => {
    expect(maskPersonalData('My OTP is 482910')).toBe('My OTP is [code]')
    expect(maskPersonalData('the code: 4821 please')).toBe('the code: [code] please')
    expect(maskPersonalData('use pin 1234')).toBe('use pin [code]')
    expect(maskPersonalData('482910 is your OTP')).toBe('[code] is your OTP')
    expect(maskPersonalData('ഒടിപി 482910 ആണ്')).toBe('ഒടിപി [code] ആണ്')
  })
  it('keeps a 4-digit year that has no such word near it', () => {
    expect(maskPersonalData('Admission 2027 batch')).toBe('Admission 2027 batch')
  })
})

describe('names after a title or a relation', () => {
  it('masks the name and keeps the title', () => {
    expect(maskPersonalData('Mr Anil Kumar called')).toBe('Mr [name] called')
    expect(maskPersonalData('Please see Dr. Suresh Nair tomorrow')).toBe('Please see Dr. [name] tomorrow')
    expect(maskPersonalData('my son Arjun is unwell')).toBe('my son [name] is unwell')
    expect(maskPersonalData('wife of Rahul Menon')).toBe('wife of [name]')
    expect(maskPersonalData('patient Meera admitted')).toBe('patient [name] admitted')
  })
  it('does not touch words that only start like a title', () => {
    expect(maskPersonalData('Android Drivers and Sonata')).toBe('Android Drivers and Sonata')
    expect(maskPersonalData('the son is here')).toBe('the son is here')
  })
  it('masks the word after a Malayalam title or relation', () => {
    expect(maskPersonalData('ഡോ. സുരേഷ് വന്നു')).toBe('ഡോ [name] വന്നു')
    expect(maskPersonalData('എന്റെ മകൾ അനു ആണ്')).toBe('എന്റെ മകൾ [name] ആണ്')
    expect(maskPersonalData('ശ്രീമതി ലത വിളിച്ചു')).toBe('ശ്രീമതി [name] വിളിച്ചു')
  })
  it('takes the Title-case word beside a known name too', () => {
    expect(maskPersonalData('Rahul Menon asked', nameWords('Rahul'))).toBe('[name] asked')
  })
})

describe('known names with endings', () => {
  it('masks a name with a Malayalam ending and a Manglish ending, whole words only', () => {
    const names = nameWords('Rahul Menon', 'രാഹുൽ')
    expect(maskPersonalData('Rahulinte fee', names)).toBe('[name] fee')
    expect(maskPersonalData('Menonode parayu', names)).toBe('[name] parayu')
    expect(maskPersonalData('Rahulന്റെ ഫീസ്', names)).toBe('[name] ഫീസ്')
    expect(maskPersonalData('രാഹുലിന്റെ ഫീസ് എത്ര', names)).toBe('[name] ഫീസ് എത്ര')
    expect(maskPersonalData('Menonwood is a place', names)).toBe('Menonwood is a place')
  })
  it('a three-letter name never takes an ending', () => {
    expect(maskPersonalData('Anu said Anuvada', nameWords('Anu'))).toBe('[name] said Anuvada')
  })
})

describe('digits in other scripts and several phones', () => {
  it('reads Malayalam and Devanagari digits as numbers', () => {
    expect(asciiDigits('൯൮൭൬൫൪൩൨൧൦ and ९८७६५४३२१०')).toBe('9876543210 and 9876543210')
    expect(maskPersonalData('വിളിക്കൂ ൯൮൭൬൫൪൩൨൧൦')).toBe('വിളിക്കൂ [phone]')
    expect(maskPersonalData('फोन ९८७६५४३२१०')).toBe('फोन [phone]')
    expect(looksPersonal('call ൯൮൭൬൫൪൩൨൧൦')).toBe(true)
  })
  it('masks every number when several are written with spaces between', () => {
    expect(maskPersonalData('9876543210 9123456789')).toBe('[phone] [phone]')
    // Five-digit groups look like one long card number to the id rule first; either way no digit is left.
    expect(maskPersonalData('98765 43210 91234 56789')).not.toMatch(/\d/)
    expect(maskPersonalData('+91 98765 43210 +91 91234 56789')).toBe('[phone] [phone]')
    expect(maskPersonalData('call 9876543210, 9123456789 or 9000000000')).not.toMatch(/\d{5}/)
    expect(looksPersonal('9876543210 9123456789')).toBe(true)
  })
})

describe('personal sentences in Malayalam and Manglish', () => {
  it('hides an amount in a Malayalam sentence about one person', () => {
    const out = maskPersonalData('നിങ്ങളുടെ പേയ്മെന്റ് 5000 രൂപ ലഭിച്ചു. കോഴ്സ് ഫീസ് 10,400 രൂപ ആണ്.')
    expect(out).toContain('[amount]')
    expect(out).not.toContain('5000')
    expect(out).toContain('10,400')
  })
  it('hides an amount in a Manglish sentence about one person', () => {
    const out = maskPersonalData('Ningalude baaki Rs 2,500 aanu. Course fee Rs 10,400.')
    expect(out).toContain('[amount]')
    expect(out).not.toContain('2,500')
    expect(out).toContain('10,400')
  })
})

describe('maskForDisplay', () => {
  it('masks and caps text shown on the page or used to pre-fill a form', () => {
    expect(maskForDisplay('fee for Mr Anil Kumar 9876543210?')).toBe('fee for Mr [name] [phone]?')
    expect(maskForDisplay('x'.repeat(300), 50)).toHaveLength(50)
  })
})

describe('looksPersonal', () => {
  it('flags leftovers and placeholders, passes clean text', () => {
    expect(looksPersonal('write to a@b.co')).toBe(true)
    expect(looksPersonal('call 9876543210')).toBe(true)
    expect(looksPersonal('Dear [name]')).toBe(true)
    expect(looksPersonal('The office opens at 9 am.')).toBe(false)
  })
  it('flags a left-over placeholder for a date or code, and a name after a title', () => {
    expect(looksPersonal('Born on [date]')).toBe(true)
    expect(looksPersonal('Use [code] to log in')).toBe(true)
    expect(looksPersonal('Ask Dr. Suresh Nair')).toBe(true)
    expect(looksPersonal('ശ്രീമതി ലതയെ വിളിക്കൂ')).toBe(true)
  })
  it('flags two Title-case words next to a masked token', () => {
    expect(looksPersonal('Anil Kumar [phone]')).toBe(true)
    expect(looksPersonal('[name] Anil Kumar')).toBe(true)
  })
  it('flags one of the chat\'s own names that came back, with an ending, but not a longer word', () => {
    const names = nameWords('Rahul Menon')
    expect(looksPersonal('Ask Rahulinte office', names)).toBe(true)
    expect(looksPersonal('The Menonwood campus', names)).toBe(false)
  })
  it('passes a clean answer with a price and a time', () => {
    expect(looksPersonal('The fee is Rs 10,400 and classes run 10:30 to 4.')).toBe(false)
    expect(looksPersonal('Visit Calicut Medical College Road 2027')).toBe(false)
  })
})

describe('what is sent to the model', () => {
  const rows = [
    { conversation_id: 'c1', sender_type: 'customer', content_text: 'Hi I am Rahul, my number is 9876543210, what is the hostel fee?', created_at: new Date(1), contact_name: 'Rahul Menon', agent_name: 'Asha K' },
    { conversation_id: 'c1', sender_type: 'agent', content_text: 'Hello Rahul, this is Asha. The hostel fee is Rs 4,000 per month, payable by the 5th.', created_at: new Date(2), contact_name: 'Rahul Menon', agent_name: 'Asha K' },
  ]

  it('builds a pair from a question and a staff reply', () => {
    expect(pairsFromMessages(rows)).toHaveLength(1)
  })

  it('never lets names or numbers reach the prompt', () => {
    const prompt = suggestionPrompt(pairsFromMessages(rows).map(maskedPair))
    expect(prompt).not.toMatch(/Rahul|Asha|9876543210/)
    expect(prompt).toContain('hostel fee')
    expect(prompt).toContain('4,000')
  })

  it('skips a chat with no real staff reply', () => {
    expect(pairsFromMessages([rows[0], { ...rows[1], content_text: 'ok' }])).toEqual([])
  })
})

describe('parseDrafts', () => {
  it('reads fenced JSON and keeps only clean, numbered drafts', () => {
    const reply = '```json\n[{"i":1,"question":"What is the hostel fee?","answer":"Rs 4,000 per month, due by the 5th."},{"i":2,"question":"Q about [name]","answer":"Something long enough here"},{"i":9,"question":"Out of range q","answer":"Out of range answer"}]\n```'
    const d = parseDrafts(reply, 2)
    expect(d).toHaveLength(1)
    expect(d[0].i).toBe(1)
  })
  it('drops a draft that still carries a phone number or e-mail', () => {
    expect(parseDrafts('[{"i":1,"question":"Who do I call?","answer":"Call 9876543210 for help"}]', 1)).toEqual([])
    expect(parseDrafts('[{"i":1,"question":"Where to write?","answer":"Mail us at help@school.org"}]', 1)).toEqual([])
  })
  it('returns nothing for prose or broken JSON', () => {
    expect(parseDrafts('Sorry, none.', 3)).toEqual([])
    expect(parseDrafts('[{"i":1,', 3)).toEqual([])
  })
})

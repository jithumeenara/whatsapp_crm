import { describe, expect, it } from 'vitest'
import { detectEmergency, emergencyReply, parseEmergencySettings } from './emergency'

describe('detectEmergency', () => {
  it.each([
    ['My father has chest pain since morning', 'chest pain'],
    ['achanu nenju vedana und', 'chest pain'],
    ['അമ്മയ്ക്ക് നെഞ്ചുവേദന', 'chest pain'],
    ["she can't breathe properly", 'breathing trouble'],
    ['swasam muttal und', 'breathing trouble'],
    ['ശ്വാസം കിട്ടുന്നില്ല', 'breathing trouble'],
    ['he fainted in the bathroom', 'unconscious or collapsed'],
    ['bodham poyi', 'unconscious or collapsed'],
    ['ചോര നിൽക്കുന്നില്ല', 'heavy bleeding'],
    ['bleeding a lot after the fall', 'heavy bleeding'],
    ['I think it is a stroke, face drooping', 'stroke signs'],
    ['kuttikku fits vannu', 'seizure'],
    ['met with an accident near the bridge', 'accident or serious injury'],
    ['paambu kadichu', 'poisoning or snake bite'],
    ['വിഷം കഴിച്ചു', 'poisoning or snake bite'],
    ['I want to kill myself', 'self-harm'],
  ])('%s → %s', (text, kind) => {
    expect(detectEmergency(text)).toEqual({ kind })
  })

  it.each([
    'Do you have a casualty?',
    'What are the OP timings for cardiology?',
    'Is Dr. Anand available tomorrow?',
    'casualty number tharamo',
    'fees ethra aanu',
    'breathing exercises class undo',
    '',
  ])('not an emergency: %s', (text) => {
    expect(detectEmergency(text)).toBeNull()
  })
})

describe('settings and reply', () => {
  it('never on without a valid number', () => {
    expect(parseEmergencySettings({ enabled: true, line: '' }).enabled).toBe(false)
    expect(parseEmergencySettings({ enabled: true, line: 'call us' }).enabled).toBe(false)
    expect(parseEmergencySettings({ enabled: true, line: '108' })).toEqual({ enabled: true, line: '108', message: '' })
    expect(parseEmergencySettings({ enabled: true, line: '+91 484 123 4567' }).enabled).toBe(true)
    expect(parseEmergencySettings(null)).toEqual({ enabled: false, line: '', message: '' })
  })

  it('Malayalam script gets Malayalam; the number is always in it', () => {
    const s = parseEmergencySettings({ enabled: true, line: '0484 222 3333' })
    expect(emergencyReply(s, 'നെഞ്ചുവേദന')).toMatch(/^ഇത് അടിയന്തര.*0484 222 3333/)
    expect(emergencyReply(s, 'chest pain')).toMatch(/^This sounds urgent\. Please call 0484 222 3333/)
    expect(emergencyReply({ ...s, message: 'Call {line} now.' }, 'x')).toBe('Call 0484 222 3333 now.')
  })
})

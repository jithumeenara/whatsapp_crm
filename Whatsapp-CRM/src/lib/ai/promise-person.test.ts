import { describe, it, expect } from 'vitest'
import { promisesPerson } from './promise-person'

// Owner rule: whenever the assistant tells a customer that a colleague will
// contact them, the team must be alerted — even when the model said it in
// an ordinary reply without handing over.

describe('promisesPerson', () => {
  it.each([
    'A colleague will contact you shortly.',
    'Our team will call you back tomorrow.',
    'Someone from our team will get back to you.',
    'Let me connect you with a team member who can help with that.',
    'A colleague will share the exact price.',
    'I have passed this to our team and a staff member will reach out.',
    'We will call you back during working hours.',
    'ഞങ്ങളുടെ ടീമിൽ നിന്ന് ഒരാൾ നിങ്ങളെ ബന്ധപ്പെടും.',
    'ഞങ്ങൾ നിങ്ങളെ തിരിച്ചു വിളിക്കും.',
  ])('spots: %s', (text) => {
    expect(promisesPerson(text)).toBe(true)
  })

  it.each([
    'The fee is listed on our website.',
    'Our team meets every Monday.',
    'You can call us on the office number.',
    'Classes start on 5 December.',
    // Review: ordinary replies that paged the team in the first version.
    "We'll help you choose the right course.",
    'We will share the brochure below.',
    'We will gladly assist you with fees.',
    'Our team will help you pick a batch that suits you.',
    '',
  ])('ignores: %s', (text) => {
    expect(promisesPerson(text)).toBe(false)
  })
})

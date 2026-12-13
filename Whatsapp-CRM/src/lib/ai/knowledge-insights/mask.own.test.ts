import { describe, expect, it } from 'vitest'
import * as mask from './mask'

// Bug: looksPersonal also blocked the business's own contact details and the
// [name]/[phone]/[date] placeholders the masking itself writes, so approving
// an unedited suggestion could fail; and the refusal did not say what it found.
const own = { phones: ['0484 2345678'.replace(/\D/g, '')], emails: ['info@clinic.in'] }
const problem = (t: string, o = own) => (mask as any).personalProblem(t, [], o) as string | null

describe('personalProblem', () => {
  it('lets the mask placeholders through', () => {
    expect(problem('Dr. [name] is in on [date]; call [phone] or write to [email].')).toBeNull()
  })
  it('lets the business\'s own phone number and e-mail through', () => {
    expect(problem('Call reception at 0484 2345678 or mail Info@Clinic.in')).toBeNull()
    expect(problem('Call reception on +91 484 2345678')).toBeNull()
  })
  it('names a foreign phone number, masked', () => {
    expect(problem('Ring Anu on 9876543210 please')).toBe('Remove the phone number 98xxxxx210 first.')
  })
  it('names a foreign e-mail address, masked', () => {
    expect(problem('Write to anu@example.com')).toBe('Remove the e-mail address a***@example.com first.')
  })
  it('falls back to the general sentence when several kinds are found', () => {
    expect(problem('Anu 9876543210 anu@example.com')).toBe('Remove names, phone numbers and e-mail addresses first.')
  })
  it('is null for clean text', () => {
    expect(problem('The course costs 5000.')).toBeNull()
  })
})

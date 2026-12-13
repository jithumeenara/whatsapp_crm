import { describe, expect, it } from 'vitest'
import { personalProblem } from './mask'

// Re-review: shapes of numbers and addresses that slipped past personalProblem.
const own = { phones: ['04712345678'], emails: ['info@clinic.com'] }
const phone = /^Remove the phone number /
const p = (t: string) => personalProblem(t, [], own)

describe('M1 customer number joined to the business number by a separator', () => {
  it.each(['Call 9876543210-04712345678', 'Ph 98765-43210-0471-2345678', 'Call 9876543210.04712345678'])('%s', (t) => {
    expect(p(t)).toMatch(phone)
  })
  it('does not count a piece of more than 13 digits as the business number', () => {
    expect(p('Call 9876543210471234567804712345678')).toMatch(phone)
  })
  it('the business number alone is still fine', () => {
    expect(p('Call 0471-2345678')).toBeNull()
    expect(p('Call 0471.2345678')).toBeNull()
  })
})

describe('M2 numbers glued to words', () => {
  it.each(['Mob No.9876543210', 'Ph.No.9876543210', 'contact9876543210', 'call 9876543210pls', 'mobile:9876543210'])('%s', (t) => {
    expect(p(t)).toMatch(phone)
  })
  it('an order id is still not a phone', () => {
    expect(p('Order ABC12345678 shipped')).toBeNull()
  })
})

describe('L1 separators and hidden characters', () => {
  it.each(['98765–43210', '98765—43210', '98765/43210', '98765_43210', '98765​43210', '98765‍43210﻿'])('%j', (t) => {
    expect(p(t)).toMatch(phone)
  })
})

describe('L2 other digit scripts', () => {
  it.each(['٩٨٧٦٥٤٣٢١٠', '９８７６５４３２１０'])('%s', (t) => {
    expect(p(`Call ${t}`)).toMatch(phone)
  })
})

describe('L3 addresses', () => {
  it('reports an address that only looks like the business one', () => {
    expect(p('info@clínic.com')).toMatch(/^Remove the e-mail address /)
    expect(p('anüinfo@clinic.com')).toMatch(/^Remove the e-mail address /)
  })
  it('a leading dot does not hide the business address', () => {
    expect(p('Mail .info@clinic.com')).toBeNull()
  })
})

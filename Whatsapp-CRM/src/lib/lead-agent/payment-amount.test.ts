import { describe, expect, it } from 'vitest'

// Step 7d-2: the amount of a payment link comes only from the business's own catalog or
// customer-safe knowledge, found by code. Unsure = no link suggested.
import { amountFromCatalog, amountFromKnowledge, amountsIn, catalogNamesItem } from './payment-amount'

describe('amountsIn', () => {
  it('reads rupee amounts written the usual ways', () => {
    expect(amountsIn('Fee: ₹2,500 per month')).toEqual([2500])
    expect(amountsIn('Rs. 1200/- only')).toEqual([1200])
    expect(amountsIn('INR 45,000.50 total')).toEqual([45000.5])
    expect(amountsIn('3500 rupees')).toEqual([3500])
    expect(amountsIn('Rs 500 and Rs 750')).toEqual([500, 750])
  })
  it('ignores numbers that are not money', () => {
    expect(amountsIn('Batch of 2026, 30 seats, call 9847012345')).toEqual([])
  })
})

describe('amountFromCatalog', () => {
  const p = (name: string, price: number | null, extra: Record<string, unknown> = {}) => ({ id: name, name, price, currency: 'INR', availability: 'in stock', ...extra })
  it('one product matches: its exact price', () => {
    expect(amountFromCatalog('nursing course', [p('GNM Nursing Course', 85000), p('Lab coat', 600)])).toEqual({ amount: 85000, label: 'GNM Nursing Course', source: 'catalog' })
  })
  it('two products match, or none: unsure', () => {
    expect(amountFromCatalog('course', [p('Nursing course', 85000), p('Pharmacy course', 60000)])).toBeNull()
    expect(amountFromCatalog('hostel', [p('Lab coat', 600)])).toBeNull()
  })
  it('no price, another currency or out of stock: not used', () => {
    expect(amountFromCatalog('lab coat', [p('Lab coat', null)])).toBeNull()
    expect(amountFromCatalog('lab coat', [p('Lab coat', 20, { currency: 'USD' })])).toBeNull()
    expect(amountFromCatalog('lab coat', [p('Lab coat', 600, { availability: 'out of stock' })])).toBeNull()
  })
})

describe('amountFromKnowledge', () => {
  const docs = [
    { id: 'd1', title: '2026 fees', content: 'GNM nursing: ₹85,000 per year\nPharmacy diploma: ₹60,000 per year\nHostel: ₹4,000 a month' },
  ]
  const qa = [{ id: 'q1', question: 'What is the registration fee?', answer: 'The registration fee is Rs. 500.' }]
  it('the item sits on a line with exactly one amount: that amount, with where it came from', () => {
    expect(amountFromKnowledge('hostel', docs, [])).toEqual({ amount: 4000, label: '2026 fees', source: 'knowledge', line: 'Hostel: ₹4,000 a month' })
    expect(amountFromKnowledge('registration fee', [], qa)).toEqual({ amount: 500, label: 'What is the registration fee?', source: 'knowledge', line: 'The registration fee is Rs. 500.' })
  })
  it('the item appears with two different amounts, or not at all: unsure', () => {
    const two = [{ id: 'd2', title: 'Old and new', content: 'Hostel: ₹4,000 a month\nHostel (AC): ₹6,000 a month' }]
    expect(amountFromKnowledge('hostel', two, [])).toBeNull()
    expect(amountFromKnowledge('bus pass', docs, [])).toBeNull()
  })
  it('a vague item (only short or common words) is never matched', () => {
    expect(amountFromKnowledge('the fee', docs, qa)).toBeNull()
  })
})

describe('item words match whole words', () => {
  it('a word inside another word is not a match', () => {
    const docs = [{ id: 'd1', title: 'Fees', content: 'Heart check-up: Rs. 1500' }]
    expect(amountFromKnowledge('art class fee', docs, [])).toBeNull()
  })
  it('a plural still matches', () => {
    const docs = [{ id: 'd1', title: 'Fees', content: 'Diploma courses: Rs. 30,000' }]
    expect(amountFromKnowledge('diploma course', docs, [])?.amount).toBe(30000)
  })
  it('Malayalam words keep their vowel signs', () => {
    const docs = [{ id: 'd1', title: 'ഫീസ്', content: 'രജിസ്ട്രേഷൻ ഫീസ് ₹500' }]
    expect(amountFromKnowledge('രജിസ്ട്രേഷൻ', docs, [])?.amount).toBe(500)
  })
})

describe('review fixes: anything unsure on a matching line means no amount at all', () => {
  const one = (content: string, item = 'GNM nursing') => amountFromKnowledge(item, [{ title: 'Fees', content }], [])
  it('lakh, crore and k are never read as small amounts', () => {
    expect(one('GNM nursing: ₹1.5 lakh')).toBeNull()
    expect(one('GNM nursing: Rs 25k')).toBeNull()
    expect(one('GNM nursing: ₹2 crore')).toBeNull()
  })
  it('a range, a discount, a starting price or tax on top: unsure', () => {
    expect(one('GNM nursing: Rs 500 to 800')).toBeNull()
    expect(one('GNM nursing: ₹500-800')).toBeNull()
    expect(one('GNM nursing: 500-800/-')).toBeNull()
    expect(one('GNM nursing: flat ₹500 off')).toBeNull()
    expect(one('GNM nursing: INR 5,000 + GST')).toBeNull()
    expect(one('GNM nursing: from ₹5,000 onwards')).toBeNull()
  })
  it('an amount written with rs after it counts, so two amounts are seen', () => {
    expect(amountsIn('tuition 5000 rs')).toEqual([5000])
    expect(one('GNM nursing: Rs.200 registration, tuition 5000 rs')).toBeNull()
  })
  it('a year range next to a single fee is still fine', () => {
    expect(one('GNM nursing (2026-2027 batch): ₹85,000')?.amount).toBe(85000)
  })
})

describe('review fixes: short words and exact words pick the product', () => {
  const docs = [{ id: 'd', title: 'Fees', content: 'Class 12 tuition: ₹3,000 a month\nBA English course: Rs. 20,000\nEntrance consultation ₹500' }]
  it('a number or a short word in the item must be there too', () => {
    expect(amountFromKnowledge('Class 10 tuition', docs, [])).toBeNull()
    expect(amountFromKnowledge('MA English course', docs, [])).toBeNull()
    expect(amountFromKnowledge('Class 12 tuition', docs, [])?.amount).toBe(3000)
  })
  it('a word that only starts another word is not a match', () => {
    expect(amountFromKnowledge('ENT consultation', docs, [])).toBeNull()
  })
})

describe('review fixes: the catalog names the item but is unsure', () => {
  const p = (name: string, price: number | null, more: Record<string, unknown> = {}) => ({ id: name, name, price, currency: 'INR', availability: 'in stock', ...more })
  it('catalogNamesItem says the catalog has it, even when no price can be used', () => {
    expect(catalogNamesItem('nursing course', [p('Nursing course', 85000), p('Nursing course (evening)', 60000)])).toBe(true)
    expect(catalogNamesItem('lab coat', [p('Lab coat', 600, { availability: 'out of stock' })])).toBe(true)
    expect(catalogNamesItem('hostel', [p('Lab coat', 600)])).toBe(false)
  })
})

describe('review fixes 2', () => {
  const one = (content: string, item = 'MRI scan') => amountFromKnowledge(item, [{ title: 'Prices', content }], [])
  it('a figure that is not the price (free above, old price, deposit) is unsure', () => {
    expect(one('Free MRI scan on orders above ₹10,000')).toBeNull()
    expect(one('MRI scan was ₹6000, now call us')).toBeNull()
    expect(one('MRI scan: refundable deposit ₹1,000')).toBeNull()
  })
  it('an item longer than eight checked words is not used', () => {
    expect(one('MRI scan: ₹4,500', 'MRI scan full and final settlement of all the dues now')).toBeNull()
    expect(one('MRI scan: ₹4,500')?.line).toBe('MRI scan: ₹4,500')
  })
})

describe('review fixes 3', () => {
  it('an unsure word in the question counts too', () => {
    const qa = [{ question: 'What is the advance for surgery?', answer: '₹5000' }]
    expect(amountFromKnowledge('surgery', [], qa)).toBeNull()
  })
})

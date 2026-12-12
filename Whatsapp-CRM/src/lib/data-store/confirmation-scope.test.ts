import { describe, expect, it } from 'vitest'
import { lookupScope } from './confirmation-lookup'

const fields = [
  { key: 'contact_phone', type: 'phone' },
  { key: 'p_phone', type: 'phone' },
  { key: 'name', type: 'text' },
]
const rows = [
  { contact_phone: '+91 98765 11111', p_phone: '+91 98765 22222', name: 'Anu' },
  { contact_phone: '+91 98765 11111', p_phone: '+91 98765 33333', name: 'Binu' },
  { contact_phone: '+91 98765 11111', p_phone: '+91 98765 44444', name: 'Chitra' },
]
const group = ['p_phone', 'name']

describe('how much of a group a person may see (bug found in review: one member’s digits opened everyone’s details)', () => {
  it('the digits of the phone given once on the form open the whole batch', () => {
    expect(lookupScope(fields, group, rows, '1111')).toEqual({ kind: 'all' })
  })

  it('the digits of one person’s own phone open that person only', () => {
    expect(lookupScope(fields, group, rows, '3333')).toEqual({ kind: 'person', index: 1 })
    expect(lookupScope(fields, group, rows, '2222')).toEqual({ kind: 'person', index: 0 })
  })

  it('other digits open nothing', () => {
    expect(lookupScope(fields, group, rows, '9999')).toBeNull()
    expect(lookupScope(fields, group, rows, null)).toBeNull()
  })

  it('a form with no group: its one phone opens the one row', () => {
    expect(lookupScope(fields, [], [rows[0]], '1111')).toEqual({ kind: 'all' })
    expect(lookupScope(fields, [], [rows[0]], '2222')).toEqual({ kind: 'all' })
  })

  it('a group whose only phone is per person: that phone opens that person only, never the batch', () => {
    const perPerson = [{ key: 'p_phone', type: 'phone' }, { key: 'name', type: 'text' }]
    expect(lookupScope(perPerson, group, rows, '3333')).toEqual({ kind: 'person', index: 1 })
  })
})

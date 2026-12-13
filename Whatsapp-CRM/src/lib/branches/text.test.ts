import { describe, expect, it } from 'vitest'
import { earlierLeadsMessage } from './text'

describe('earlierLeadsMessage', () => {
  it('says the real count and the branch', () => {
    expect(earlierLeadsMessage(12, 'North')).toBe('This places 12 earlier leads in North.')
    expect(earlierLeadsMessage(1, 'North')).toBe('This places 1 earlier lead in North.')
  })
  it('says nothing when there are none', () => {
    expect(earlierLeadsMessage(0, 'North')).toBeNull()
  })
})

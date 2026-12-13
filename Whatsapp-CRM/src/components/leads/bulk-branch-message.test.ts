import { describe, expect, it } from 'vitest'
import { bulkBranchMessage } from './bulk-branch-select'

describe('bulkBranchMessage', () => {
  it('says plainly when nothing changed', () => {
    expect(bulkBranchMessage({ updated: 0, skipped: 3 }, 'North')).toBe('No leads changed')
  })
  it('counts what changed and what was skipped', () => {
    expect(bulkBranchMessage({ updated: 2, skipped: 1 }, 'North')).toBe('2 leads set to North — 1 skipped')
    expect(bulkBranchMessage({ updated: 1 }, 'North')).toBe('1 lead set to North')
  })
  it('the number-branch option has its own words', () => {
    expect(bulkBranchMessage({ updated: 2 }, null)).toBe("2 leads now use their number's branch")
  })
})

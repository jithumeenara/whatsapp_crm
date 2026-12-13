import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { cleanBranchName } from './store'

describe('cleanBranchName', () => {
  it('trims and squeezes spaces', () => {
    expect(cleanBranchName('  East   side ')).toBe('East side')
  })
  it('strips control, zero-width and bidi characters', () => {
    expect(cleanBranchName('Ko\u0000chi​')).toBe('Kochi')
    expect(cleanBranchName('‮Kochi‬')).toBe('Kochi')
    expect(cleanBranchName('A⁦B⁩')).toBe('AB')
    expect(cleanBranchName('Tab\there\u007f')).toBe('Tab here')
  })
  it('refuses a name that is empty once those are gone', () => {
    expect(cleanBranchName('​‮ ')).toBeNull()
    expect(cleanBranchName('')).toBeNull()
    expect(cleanBranchName(5)).toBeNull()
  })
})

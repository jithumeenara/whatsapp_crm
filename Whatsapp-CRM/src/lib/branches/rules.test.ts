import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ err: null as unknown, logs: 0 }))
vi.mock('@/lib/db', () => ({
  prisma: { branch: { findMany: async () => { if (h.err) throw h.err; return [{ id: 'b', name: 'North', is_active: true }] } } },
}))

import { cleanBranchName, listBranches } from './store'

beforeEach(() => { h.err = null; vi.spyOn(console, 'error').mockImplementation(() => { h.logs++ }); h.logs = 0 })

describe('listBranches on a server without migration 225', () => {
  it('is an empty list (and says so once), not an error', async () => {
    h.err = Object.assign(new Error('The table `public.branches` does not exist in the current database.'), { code: 'P2021' })
    expect(await listBranches('a')).toEqual([])
    expect(await listBranches('a')).toEqual([])
    expect(h.logs).toBeLessThanOrEqual(1)
  })
  it('also for the raw Postgres code 42P01', async () => {
    h.err = Object.assign(new Error('relation "branches" does not exist'), { code: 'P2010', meta: { code: '42P01' } })
    expect(await listBranches('a')).toEqual([])
  })
  it('any other failure is still an error', async () => {
    h.err = new Error('connection lost')
    await expect(listBranches('a')).rejects.toThrow('connection lost')
  })
})

describe('cleanBranchName, more invisible characters', () => {
  it('a tab or newline is a space, not nothing', () => {
    expect(cleanBranchName('East\tside')).toBe('East side')
    expect(cleanBranchName('East\r\nside')).toBe('East side')
  })
  it('strips soft hyphen, Arabic letter mark, Mongolian vowel separator and invisible operators', () => {
    expect(cleanBranchName('Ko­chi')).toBe('Kochi')
    expect(cleanBranchName('Ko؜chi')).toBe('Kochi')
    expect(cleanBranchName('Ko᠎chi')).toBe('Kochi')
    expect(cleanBranchName('Ko⁠⁢⁤chi')).toBe('Kochi')
    expect(cleanBranchName('⁣')).toBeNull()
  })
  it('normalises to NFC so two spellings of one name are one name', () => {
    expect(cleanBranchName('Café')).toBe('Café')
  })
})

describe('cleanBranchName, blank-looking characters', () => {
  it('strips Hangul fillers, combining grapheme joiner, variation selectors and tag characters', () => {
    expect(cleanBranchName('Ko\u3164chi')).toBe('Kochi')
    expect(cleanBranchName('Ko\u115f\u1160chi')).toBe('Kochi')
    expect(cleanBranchName('Ko\uffa0chi')).toBe('Kochi')
    expect(cleanBranchName('Ko\u034fchi')).toBe('Kochi')
    expect(cleanBranchName('Ko\ufe0fchi')).toBe('Kochi')
    expect(cleanBranchName('Ko\u{e0041}\u{e007f}chi')).toBe('Kochi')
  })
  it('a name that is only such characters is refused', () => {
    expect(cleanBranchName('\u3164\u3164')).toBeNull()
    expect(cleanBranchName('\ufe0f\u034f')).toBeNull()
    expect(cleanBranchName('\u{e0041}\u{e0042}')).toBeNull()
  })
})

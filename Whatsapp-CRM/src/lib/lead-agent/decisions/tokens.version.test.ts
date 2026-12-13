import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_CODE, parseButton, signButton, splitCode, verifyButton } from './tokens'
import { parsePendingVersion } from './api'

// The reply counter no longer wraps at 90, so the button code must carry large versions.
const ID = '6f1c2a40-1111-4b5e-9c3d-000000000001'
let saved: string | undefined
beforeEach(() => { saved = process.env.NEXTAUTH_SECRET; process.env.NEXTAUTH_SECRET = 'test-secret-A' })
afterEach(() => { if (saved === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = saved })

describe('button codes with big versions', () => {
  it.each([99, 100, 1000, 999_999])('round-trips version %i within 64 bytes', (v) => {
    const code = 1000 * v + 111
    expect(code).toBeLessThanOrEqual(MAX_CODE)
    const p = signButton({ decisionId: ID, code, recipientKey: '919847012345' })
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(64)
    expect(parseButton(p)).not.toBeNull()
    expect(verifyButton(p, ID, '919847012345')).toBe(code)
    expect(splitCode(code)).toEqual({ base: 111, version: v })
  })
  it('the dashboard accepts a version above 90', () => {
    expect(parsePendingVersion(91)).toBe(91)
    expect(parsePendingVersion(999)).toBe(999)
    expect(parsePendingVersion(0)).toBeUndefined()
  })
})

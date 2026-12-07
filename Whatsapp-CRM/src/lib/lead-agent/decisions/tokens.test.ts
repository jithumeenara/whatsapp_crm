import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FIXED_BASE, FIXED_OPTION_KEYS, decisionRef, optionCode, optionFromCode, parseButton, signButton, verifyButton } from './tokens'

const ID = '6f1c2a40-1111-4b5e-9c3d-000000000001'
const OTHER_ID = '6f1c2a40-1111-4b5e-9c3d-000000000002'
const code = FIXED_BASE + FIXED_OPTION_KEYS.indexOf('make_lead')
let saved: string | undefined

beforeEach(() => {
  saved = process.env.NEXTAUTH_SECRET
  process.env.NEXTAUTH_SECRET = 'test-secret-A'
})
afterEach(() => {
  if (saved === undefined) delete process.env.NEXTAUTH_SECRET
  else process.env.NEXTAUTH_SECRET = saved
})

describe('decision button tokens', () => {
  it('round-trips for the person it was signed for, within Telegram\'s 64 bytes', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    expect(p).toMatch(/^lad:6f1c2a401111:\d+:[A-Za-z0-9_-]{10}$/)
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(64)
    expect(verifyButton(p, ID, '5123456789')).toBe(code)
  })

  it('stays short for the longest option code', () => {
    const p = signButton({ decisionId: ID, code: 999, recipientKey: '919847012345' })
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(64)
    expect(verifyButton(p, ID, '919847012345')).toBe(999)
  })

  it('a changed signature fails', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    const sig = p.slice(-10)
    const bad = `${p.slice(0, -10)}${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`
    expect(verifyButton(bad, ID, '5123456789')).toBeNull()
  })

  it('a different option with the same signature fails', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    const parts = parseButton(p)!
    const swapped = `lad:${parts.ref}:${FIXED_BASE + FIXED_OPTION_KEYS.indexOf('not_lead')}:${parts.sig}`
    expect(verifyButton(swapped, ID, '5123456789')).toBeNull()
  })

  it('a forwarded button fails for another person', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    expect(verifyButton(p, ID, '5000000001')).toBeNull()
  })

  it('a button for one decision does not open another', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    expect(verifyButton(p, OTHER_ID, '5123456789')).toBeNull()
  })

  it('a key from another secret does not verify', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    process.env.NEXTAUTH_SECRET = 'test-secret-B'
    expect(verifyButton(p, ID, '5123456789')).toBeNull()
  })

  it('rejects anything that is not the exact shape', () => {
    for (const bad of ['', 'lad:', 'lad:abc:1:xyz', 'opt_1', `lad:6f1c2a401111:1:${'A'.repeat(11)}`, `lad:6F1C2A401111:1:${'A'.repeat(10)}`, 42, null, undefined]) {
      expect(parseButton(bad)).toBeNull()
      expect(verifyButton(bad, ID, '5123456789')).toBeNull()
    }
  })

  it('refuses to sign without a recipient or with a bad id', () => {
    expect(() => signButton({ decisionId: ID, code, recipientKey: '' })).toThrow()
    expect(() => signButton({ decisionId: 'nope', code, recipientKey: 'x' })).toThrow()
    expect(decisionRef('nope')).toBeNull()
  })

  it('never throws on verify, even with no secret set', () => {
    const p = signButton({ decisionId: ID, code, recipientKey: '5123456789' })
    delete process.env.NEXTAUTH_SECRET
    const prev = process.env.ENCRYPTION_KEY
    delete process.env.ENCRYPTION_KEY
    try {
      expect(verifyButton(p, ID, '5123456789')).toBeNull()
    } finally {
      if (prev !== undefined) process.env.ENCRYPTION_KEY = prev
    }
  })
})

describe('option codes', () => {
  it('fixed keys round-trip without the stored list', () => {
    for (const key of FIXED_OPTION_KEYS) {
      const c = optionCode(key, [])
      expect(c).not.toBeNull()
      expect(optionFromCode(c!, [])).toBe(key)
    }
  })

  it('agent picks go by their place in the stored options and only resolve to agent keys', () => {
    const options = [{ key: 'agent:u1' as const }, { key: 'agent:u2' as const }, { key: 'pool' as const }]
    expect(optionCode('agent:u2', options)).toBe(1)
    expect(optionFromCode(1, options)).toBe('agent:u2')
    expect(optionFromCode(2, options)).toBeNull() // index 2 is "pool": never read as an agent
    expect(optionFromCode(7, options)).toBeNull()
    expect(optionCode('agent:ghost', options)).toBeNull()
  })

  it('rejects out of range codes', () => {
    expect(optionFromCode(-1, [])).toBeNull()
    expect(optionFromCode(1000, [])).toBeNull()
    expect(optionFromCode(FIXED_BASE + 50, [])).toBeNull()
  })
})

import { beforeAll, describe, expect, it } from 'vitest'
import {
  GATE_TTL_MS, hashDevice, hashLinkToken, isGatePayload, LINK_TOKEN, newLinkToken, signGatePayload, verifyGatePayload,
} from './follow-gate-token'

/**
 * The follow-gate button carries a signed, opaque token. Only this server
 * can make one, only for one workspace, and only for a week. A tampered,
 * expired or other-workspace token is refused — and nothing in it (gate id,
 * action) is trusted unless the signature checks.
 */

const ACC = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-2222-4333-8444-555555555555'
const GATE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

beforeAll(() => { process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-follow-gate' })

describe('gate button token', () => {
  it('round-trips gate id and action for the same workspace', () => {
    const p = signGatePayload(ACC, GATE, 'tap')
    expect(isGatePayload(p)).toBe(true)
    expect(p.length).toBeLessThan(200) // Meta payloads are capped at 1000
    expect(verifyGatePayload(p, ACC)).toEqual({ gateId: GATE, action: 'tap' })
    expect(verifyGatePayload(signGatePayload(ACC, GATE, 'recheck'), ACC)).toEqual({ gateId: GATE, action: 'recheck' })
  })

  it('does not show the workspace id in the payload', () => {
    expect(signGatePayload(ACC, GATE, 'tap')).not.toContain(ACC)
  })

  it('a token for another workspace is refused', () => {
    expect(verifyGatePayload(signGatePayload(OTHER, GATE, 'tap'), ACC)).toBeNull()
  })

  it('any change to the payload is refused (gate id, action, expiry, signature)', () => {
    const p = signGatePayload(ACC, GATE, 'tap')
    const parts = p.split('.')
    const swapGate = [...parts]; swapGate[2] = 'ffffffffbbbb4ccc8dddeeeeeeeeeeee'
    const swapAction = [...parts]; swapAction[1] = parts[1] === 't' ? 'r' : 't'
    const swapExp = [...parts]; swapExp[3] = (parseInt(parts[3], 36) + 999999).toString(36)
    const swapSig = [...parts]; swapSig[4] = parts[4].slice(0, -1) + (parts[4].endsWith('A') ? 'B' : 'A')
    for (const forged of [swapGate, swapAction, swapExp, swapSig]) {
      expect(verifyGatePayload(forged.join('.'), ACC)).toBeNull()
    }
  })

  it('expires after the private-reply week', () => {
    const issued = Date.now() - GATE_TTL_MS - 60_000
    expect(verifyGatePayload(signGatePayload(ACC, GATE, 'tap', issued), ACC)).toBeNull()
    expect(verifyGatePayload(signGatePayload(ACC, GATE, 'tap', Date.now() - 60_000), ACC)).not.toBeNull()
  })

  it('junk is refused without throwing', () => {
    for (const junk of [null, 42, '', 'FG1.', 'FG1.t.x.y.z', 'hello', 'FG1.t.' + GATE + '.zz.' + 'a'.repeat(5000)]) {
      expect(verifyGatePayload(junk, ACC)).toBeNull()
    }
  })
})

describe('content link token', () => {
  it('is long and random, and only its hash is kept', () => {
    const a = newLinkToken()
    const b = newLinkToken()
    expect(a.token).not.toBe(b.token)
    expect(LINK_TOKEN.test(a.token)).toBe(true)
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.hash).not.toContain(a.token)
    expect(hashLinkToken(a.token)).toBe(a.hash)
  })

  it('the link pattern refuses path tricks', () => {
    for (const bad of ['../etc/passwd', '..%2F..%2Fx', 'a/b', 'x'.repeat(42), 'x'.repeat(44), '']) {
      expect(LINK_TOKEN.test(bad)).toBe(false)
    }
  })

  it('device ids are hashed', () => {
    expect(hashDevice('device-1')).toMatch(/^[0-9a-f]{64}$/)
    expect(hashDevice('device-1')).not.toBe(hashDevice('device-2'))
  })
})

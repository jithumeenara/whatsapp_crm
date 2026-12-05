/**
 * Tokens for the follow gate (docs/plans/automation-gap-and-future-plan.md §1).
 *
 *  - The button payload: "FG1.<t|r>.<gate id hex>.<expiry base36>.<sig>".
 *    The signature covers every part AND the workspace id, which is not in
 *    the payload — so a token works only in the workspace whose webhook
 *    receives it, and nothing in it is believed until the signature checks.
 *    Valid for the private-reply week.
 *  - The content link (/dl/<token>): 32 random bytes; only the SHA-256 is
 *    stored, so a database read never yields a working link.
 *
 * The key is derived from ENCRYPTION_KEY for this purpose alone.
 * Free of next/server: the automation engine imports it.
 */

import crypto from 'crypto'

export const GATE_PAYLOAD_PREFIX = 'FG1.'
export const GATE_TTL_MS = 7 * 86_400_000
export type GateAction = 'tap' | 'recheck'

const UUID_HEX = /^[0-9a-f]{32}$/
const EXP = /^[0-9a-z]{1,12}$/
const SIG = /^[A-Za-z0-9_-]{32}$/

function key(): Buffer {
  const value = process.env.ENCRYPTION_KEY ?? process.env.NEXTAUTH_SECRET
  if (!value) throw new Error('No signing secret is configured.')
  return crypto.createHash('sha256').update(`${value}:follow-gate-payload`).digest()
}

function sign(body: string, accountId: string): string {
  return crypto.createHmac('sha256', key()).update(`${body}|${accountId}`).digest('base64url').slice(0, 32)
}

export function isGatePayload(p: unknown): p is string {
  return typeof p === 'string' && p.startsWith(GATE_PAYLOAD_PREFIX)
}

export function signGatePayload(accountId: string, gateId: string, action: GateAction, now = Date.now()): string {
  const hex = gateId.replace(/-/g, '').toLowerCase()
  if (!UUID_HEX.test(hex)) throw new Error('Not a gate id.')
  const body = `FG1.${action === 'tap' ? 't' : 'r'}.${hex}.${Math.floor((now + GATE_TTL_MS) / 1000).toString(36)}`
  return `${body}.${sign(body, accountId)}`
}

/** Null for anything that fails, without saying which check failed. */
export function verifyGatePayload(payload: unknown, accountId: string, now = Date.now()): { gateId: string; action: GateAction } | null {
  try {
    if (typeof payload !== 'string' || payload.length > 200 || !payload.startsWith(GATE_PAYLOAD_PREFIX)) return null
    const parts = payload.split('.')
    if (parts.length !== 5) return null
    const [, a, hex, exp, sig] = parts
    if ((a !== 't' && a !== 'r') || !UUID_HEX.test(hex) || !EXP.test(exp) || !SIG.test(sig)) return null
    const expected = Buffer.from(sign(`FG1.${a}.${hex}.${exp}`, accountId))
    const given = Buffer.from(sig)
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null
    if (parseInt(exp, 36) * 1000 < now) return null
    const gateId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    return { gateId, action: a === 't' ? 'tap' : 'recheck' }
  } catch {
    return null
  }
}

/** A /dl/ token: exactly 43 base64url characters (32 bytes). */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/

export function hashLinkToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function newLinkToken(): { token: string; hash: string } {
  const token = crypto.randomBytes(32).toString('base64url')
  return { token, hash: hashLinkToken(token) }
}

/** The browser that first opened a link, kept only as a hash. */
export function hashDevice(deviceId: string): string {
  return crypto.createHash('sha256').update(`follow-gate-device:${deviceId}`).digest('hex')
}

export const DEVICE_ID = /^[A-Za-z0-9_-]{22,64}$/

export function newDeviceId(): string {
  return crypto.randomBytes(18).toString('base64url')
}

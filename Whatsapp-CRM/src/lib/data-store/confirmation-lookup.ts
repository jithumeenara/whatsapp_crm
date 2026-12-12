/**
 * Finding a confirmation again from what the person was given: the
 * reference, plus the last four digits of the phone number they entered.
 * Pure parts only (the route does the reading and the limits).
 */

import crypto from 'crypto'
import { plainRef } from './record-ref'

/** The characters a reference is made of (Crockford base32; see makeRef). */
const REF_CODE = /^[0-9A-HJKMNP-TV-Z]{12}$/

/**
 * The reference as stored ("XXXX-XXXX-XXXX"), from what was typed: the
 * business's prefix, dashes, spaces, case and look-alikes are forgiven.
 * Null when it cannot be one.
 */
export function refFromInput(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 80) return null
  const plain = plainRef(raw)
  if (plain.length < 12) return null
  const code = plain.slice(-12)
  if (!REF_CODE.test(code)) return null
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`
}

/** Exactly four digits, however they were typed; else null. */
export function lastFourFromInput(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 20) return null
  const compact = raw.replace(/\s+/g, '')
  return /^\d{4}$/.test(compact) ? compact : null
}

const digitsOf = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '') : '')

/**
 * Does one of the phone numbers entered on the form end in these digits?
 * Every number is compared (no early exit) and an empty list is compared
 * against a placeholder, so the time taken does not say which case it was.
 */
export function secondFactorHolds(phones: ReadonlyArray<unknown>, lastFour: string | null): boolean {
  const want = Buffer.from(lastFour && /^\d{4}$/.test(lastFour) ? lastFour : 'x'.repeat(4))
  const real = phones.map(digitsOf).filter((d) => d.length >= 4)
  const candidates = real.length ? real.map((d) => d.slice(-4)) : ['----']
  let hit = false
  for (const c of candidates) {
    if (crypto.timingSafeEqual(Buffer.from(c), want) && real.length > 0 && lastFour !== null) hit = true
  }
  return hit
}

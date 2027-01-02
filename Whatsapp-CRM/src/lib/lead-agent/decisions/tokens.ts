/**
 * Button payloads for Lead AI's "ask the owner when stuck" asks.
 *
 *   lad:<ref>:<opt>:<sig>      (at most 64 bytes — Telegram's callback_data limit;
 *                               WhatsApp uses the same text as the button / row id)
 *
 *  ref  first 12 hex characters of the decision's uuid (dashes removed). It only
 *       finds the decision; nothing in the payload is believed until `sig` checks.
 *  opt  a small number naming the chosen option (see optionCode below).
 *  sig  first 10 characters (base64url) of HMAC-SHA256 over
 *       `${decisionId}:${opt}:${recipientKey}` — so a button works only for the
 *       person it was sent to (recipientKey = Telegram user id or normalized
 *       phone), only for that decision, and only for that option. A forwarded
 *       button pressed by somebody else fails.
 *
 * The key is derived from NEXTAUTH_SECRET for this purpose alone. No
 * next/server import: the lead-agent sweep (server.ts) imports this.
 */

import crypto from 'crypto'
import { BUTTON_PREFIX, type DecisionOption, type OptionKey } from './contract'

const REF = /^[0-9a-f]{12}$/
const UUID_HEX = /^[0-9a-f]{32}$/
const SIG = /^[A-Za-z0-9_-]{10}$/
const PAYLOAD = /^lad:([0-9a-f]{12}):(\d{1,9}):([A-Za-z0-9_-]{10})$/

/** The largest code in a button: the option code, plus 1000 for each typed-reply version on Send / Edit buttons. */
// Nine digits: lad: (4) + ref (12) + : + code (9) + : + sig (10) = 37 bytes, well under Telegram's 64.
export const MAX_CODE = 999_999_999

/** Splits a button code into the option code and the typed-reply version it was made for (0 = none). */
export function splitCode(code: number): { base: number; version: number } {
  return { base: code % 1000, version: Math.floor(code / 1000) }
}

/** Telegram's limit on callback_data. */
export const MAX_PAYLOAD_BYTES = 64

/** Option keys that mean the same thing for every decision: they get a fixed code. */
export const FIXED_OPTION_KEYS: readonly OptionKey[] = [
  'make_lead', 'not_lead', 'write_reply',
  'pool',
  'reply_now', 'assign_someone', 'not_now',
  'snooze_30', 'snooze_60',
  'send_reply', 'edit_reply',
  // Appended, never inserted: a code already in a sent button must keep its meaning.
  'send_reply_save',
  'merge_contacts', 'not_same',
  'call_owner', 'call_me',
  'auto_yes', 'auto_no', 'auto_ok', 'auto_undo',
]
/** Codes below this are an index into the decision's stored options (agent picks); from here on, FIXED_OPTION_KEYS. */
export const FIXED_BASE = 100

/** The code that goes into a button for `key`, or null when it cannot be named. */
export function optionCode(key: OptionKey, options: ReadonlyArray<Pick<DecisionOption, 'key'>>): number | null {
  const fixed = FIXED_OPTION_KEYS.indexOf(key)
  if (fixed >= 0) return FIXED_BASE + fixed
  if (!key.startsWith('agent:')) return null
  const index = options.findIndex((o) => o.key === key)
  return index >= 0 && index < FIXED_BASE ? index : null
}

/** The option a code names. `stored` is the decision's own option list (only agent picks are read from it). */
export function optionFromCode(code: number, stored: ReadonlyArray<{ key?: unknown }>): OptionKey | null {
  if (!Number.isInteger(code) || code < 0 || code > 999) return null
  if (code >= FIXED_BASE) return FIXED_OPTION_KEYS[code - FIXED_BASE] ?? null
  const key = stored[code]?.key
  return typeof key === 'string' && key.startsWith('agent:') && key.length > 'agent:'.length ? (key as OptionKey) : null
}

function key(): Buffer {
  const secret = process.env.NEXTAUTH_SECRET ?? process.env.ENCRYPTION_KEY
  if (!secret) throw new Error('No signing secret is configured.')
  return crypto.createHash('sha256').update(`${secret}:lead-agent-decision-button`).digest()
}

function sign(decisionId: string, code: number, recipientKey: string, optionKey?: string): string {
  // With an option key the signature also covers WHO or WHAT the button means, so a stored list that was
  // changed after the button was sent cannot point the same position at somebody else.
  const input = optionKey ? `${decisionId}:${code}:${recipientKey}:${optionKey}` : `${decisionId}:${code}:${recipientKey}`
  return crypto.createHmac('sha256', key()).update(input).digest('base64url').slice(0, 10)
}

/** The 12-character reference of a decision uuid, or null if it is not a uuid. */
export function decisionRef(decisionId: string): string | null {
  const hex = String(decisionId ?? '').replace(/-/g, '').toLowerCase()
  return UUID_HEX.test(hex) ? hex.slice(0, 12) : null
}

export function isButtonPayload(p: unknown): p is string {
  return typeof p === 'string' && p.startsWith(BUTTON_PREFIX)
}

export function signButton(args: { decisionId: string; code: number; recipientKey: string; optionKey?: string }): string {
  const ref = decisionRef(args.decisionId)
  if (!ref) throw new Error('Not a decision id.')
  if (!Number.isInteger(args.code) || args.code < 0 || args.code > MAX_CODE) throw new Error('Not an option code.')
  if (!args.recipientKey) throw new Error('A button needs a recipient.')
  const payload = `${BUTTON_PREFIX}${ref}:${args.code}:${sign(args.decisionId.toLowerCase(), args.code, args.recipientKey, args.optionKey)}`
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new Error('Button payload too long.')
  return payload
}

/** The parts of a payload, with nothing checked yet except its shape. */
export function parseButton(payload: unknown): { ref: string; code: number; sig: string } | null {
  if (typeof payload !== 'string' || Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return null
  const m = PAYLOAD.exec(payload)
  if (!m || !REF.test(m[1]) || !SIG.test(m[3])) return null
  return { ref: m[1], code: Number(m[2]), sig: m[3] }
}

/**
 * The option code when the signature is right for this decision and this
 * recipient; null for anything else, without saying which check failed.
 */
export function verifyButton(payload: unknown, decisionId: string, recipientKey: string, optionKey?: string): number | null {
  try {
    const parts = parseButton(payload)
    if (!parts || !recipientKey) return null
    const ref = decisionRef(decisionId)
    if (!ref || ref !== parts.ref) return null
    const expected = Buffer.from(sign(decisionId.toLowerCase(), parts.code, recipientKey, optionKey))
    const given = Buffer.from(parts.sig)
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null
    return parts.code
  } catch {
    return null
  }
}

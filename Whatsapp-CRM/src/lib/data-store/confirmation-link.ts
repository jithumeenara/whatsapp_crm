/**
 * The signed, expiring link to a confirmation PDF. It names one saved
 * record (or the first of a group), its reference, the language and the
 * time it stops working, and is signed with the server's own key together
 * with the form's link token — so it cannot be made up, cannot be moved to
 * another form, and cannot be extended. Server only.
 */

import { sameSignature, signFormValue } from './public-form-server'

/** One hour: long enough to read the page and click, short enough that a
 *  link left in a browser history is dead by tomorrow. */
export const PDF_LINK_TTL_MS = 60 * 60_000

const LABEL = 'data-form-pdf/v1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface PdfClaim {
  /** The saved record (the first row of a group). */
  rid: string
  /** The record's own reference, as stored. */
  ref: string
  /** Milliseconds since 1970 after which the link is dead. */
  exp: number
  /** The language the PDF is written in. */
  lang: string
}

export function signPdfLink(formToken: string, claim: PdfClaim): string {
  const payload = Buffer.from(JSON.stringify([claim.rid, claim.ref, claim.exp, claim.lang])).toString('base64url')
  return `${payload}.${signFormValue(LABEL, `${formToken}:${payload}`)}`
}

/** The claim, only when the signature is right and the link has not expired. Never throws. */
export function readPdfLink(formToken: string, value: unknown, now = Date.now()): PdfClaim | null {
  if (typeof value !== 'string' || value.length > 400) return null
  const [payload, mac, extra] = value.split('.')
  if (!payload || !mac || extra !== undefined) return null
  try {
    if (!sameSignature(mac, signFormValue(LABEL, `${formToken}:${payload}`))) return null
    const [rid, ref, exp, lang] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown[]
    if (typeof rid !== 'string' || !UUID.test(rid)) return null
    if (typeof ref !== 'string' || !ref || ref.length > 40) return null
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now) return null
    if (typeof lang !== 'string' || lang.length > 8) return null
    return { rid: rid.toLowerCase(), ref, exp, lang }
  } catch {
    return null
  }
}

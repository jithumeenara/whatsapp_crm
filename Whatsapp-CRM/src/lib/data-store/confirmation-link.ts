/**
 * The signed, expiring link to a confirmation PDF. It names one saved
 * record (or the first of a group), the language, whether the details are
 * masked, and the time it stops working, and is signed with the server's own
 * key together with the form's link token — so it cannot be made up, cannot
 * be moved to another form, and cannot be extended. Server only.
 *
 * The reference is NOT in the link: a link is pasted into chats and kept in
 * browser history, and the reference is half of what the lookup page asks
 * for. The link carries a keyed tag of the reference instead; the route reads
 * the reference from the record (by id, inside the form's table and account)
 * and the tag must match it.
 *
 * Two checks, so the cheap one can run before anything is counted or read:
 *  - checkPdfLink: the signature and the expiry, no database;
 *  - linkMatchesRef: the tag against the record's reference, after the read.
 */

import { sameSignature, signFormValue } from './public-form-server'

/** One hour: long enough to read the page and click, short enough that a
 *  link left in a browser history is dead by tomorrow. */
export const PDF_LINK_TTL_MS = 60 * 60_000

const LABEL = 'data-form-pdf/v2'
const TAG_LABEL = 'data-form-pdf-ref/v2'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface PdfClaim {
  /** The saved record (the first row of a group). */
  rid: string
  /** The record's own reference, as stored. Signed, never carried. */
  ref: string
  /** Milliseconds since 1970 after which the link is dead. */
  exp: number
  /** The language the PDF is written in. */
  lang: string
  /** Phones, emails, addresses and birth dates masked (a link from the lookup page). */
  masked: boolean
}

/** What a link says once its signature and expiry are good. */
export interface PdfLinkParts {
  rid: string
  exp: number
  lang: string
  masked: boolean
  tag: string
}

const tagOf = (formToken: string, c: Pick<PdfClaim, 'rid' | 'ref' | 'exp' | 'lang' | 'masked'>) =>
  signFormValue(TAG_LABEL, `${formToken}:${c.rid}:${c.ref}:${c.exp}:${c.lang}:${c.masked ? 1 : 0}`)

export function signPdfLink(formToken: string, claim: PdfClaim): string {
  const payload = Buffer.from(JSON.stringify([claim.rid, claim.exp, claim.lang, tagOf(formToken, claim), claim.masked])).toString('base64url')
  return `${payload}.${signFormValue(LABEL, `${formToken}:${payload}`)}`
}

/** The link's parts, only when the signature is right and it has not expired. Never throws, never reads the database. */
export function checkPdfLink(formToken: string, value: unknown, now = Date.now()): PdfLinkParts | null {
  if (typeof value !== 'string' || value.length > 400) return null
  const [payload, mac, extra] = value.split('.')
  if (!payload || !mac || extra !== undefined) return null
  try {
    if (!sameSignature(mac, signFormValue(LABEL, `${formToken}:${payload}`))) return null
    const [rid, exp, lang, tag, masked] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown[]
    if (typeof rid !== 'string' || !UUID.test(rid)) return null
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now) return null
    if (typeof lang !== 'string' || lang.length > 8) return null
    if (typeof tag !== 'string' || tag.length > 64 || typeof masked !== 'boolean') return null
    return { rid: rid.toLowerCase(), exp, lang, masked, tag }
  } catch {
    return null
  }
}

/** Does the record's reference — read from the database by id — belong to this link? */
export function linkMatchesRef(formToken: string, parts: PdfLinkParts, ref: string): boolean {
  try {
    return sameSignature(parts.tag, tagOf(formToken, { rid: parts.rid, ref, exp: parts.exp, lang: parts.lang, masked: parts.masked }))
  } catch {
    return false
  }
}

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PDF_LINK_TTL_MS, readPdfLink, signPdfLink } from './confirmation-link'

const TOKEN_A = 'A'.repeat(43)
const TOKEN_B = 'B'.repeat(43)
const claim = { rid: '11111111-2222-4333-8444-555555555555', ref: 'ABCD-EFGH-JKMN', exp: 2_000_000, lang: 'ml' }

let saved: string | undefined
beforeEach(() => {
  saved = process.env.NEXTAUTH_SECRET
  process.env.NEXTAUTH_SECRET = 'test-secret-for-pdf-links'
})
afterEach(() => {
  process.env.NEXTAUTH_SECRET = saved
})

describe('signed confirmation PDF link', () => {
  it('reads back what was signed while it is fresh', () => {
    const link = signPdfLink(TOKEN_A, claim)
    expect(readPdfLink(TOKEN_A, link, 1_000_000)).toEqual(claim)
  })

  it('is dead once it expires', () => {
    const link = signPdfLink(TOKEN_A, claim)
    expect(readPdfLink(TOKEN_A, link, claim.exp)).toBeNull()
    expect(readPdfLink(TOKEN_A, link, claim.exp + 1)).toBeNull()
  })

  it('does not work under another form’s token', () => {
    expect(readPdfLink(TOKEN_B, signPdfLink(TOKEN_A, claim), 1_000_000)).toBeNull()
  })

  it('cannot be changed: a new record, reference, expiry or language breaks the signature', () => {
    const link = signPdfLink(TOKEN_A, claim)
    const [payload, mac] = link.split('.')
    const forged = Buffer.from(JSON.stringify([claim.rid.replace('1111', '9999'), claim.ref, claim.exp, claim.lang])).toString('base64url')
    expect(readPdfLink(TOKEN_A, `${forged}.${mac}`, 1_000_000)).toBeNull()
    const longer = Buffer.from(JSON.stringify([claim.rid, claim.ref, claim.exp + 10 ** 9, claim.lang])).toString('base64url')
    expect(readPdfLink(TOKEN_A, `${longer}.${mac}`, 1_000_000)).toBeNull()
    expect(readPdfLink(TOKEN_A, `${payload}.${'x'.repeat(mac.length)}`, 1_000_000)).toBeNull()
  })

  it('refuses junk without throwing', () => {
    for (const bad of [undefined, null, 5, '', '.', 'a.b.c', 'x'.repeat(500), '!!!.???']) {
      expect(readPdfLink(TOKEN_A, bad, 1_000_000)).toBeNull()
    }
  })

  it('lives one hour', () => {
    expect(PDF_LINK_TTL_MS).toBe(3_600_000)
  })
})

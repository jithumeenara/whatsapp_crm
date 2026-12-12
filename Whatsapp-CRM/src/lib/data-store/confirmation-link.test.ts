import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PDF_LINK_TTL_MS, checkPdfLink, linkMatchesRef, signPdfLink } from './confirmation-link'

const TOKEN_A = 'A'.repeat(43)
const TOKEN_B = 'B'.repeat(43)
const claim = { rid: '11111111-2222-4333-8444-555555555555', ref: 'ABCD-EFGH-JKMN', exp: 2_000_000, lang: 'ml', masked: false }

let saved: string | undefined
beforeEach(() => {
  saved = process.env.NEXTAUTH_SECRET
  process.env.NEXTAUTH_SECRET = 'test-secret-for-pdf-links'
})
afterEach(() => {
  process.env.NEXTAUTH_SECRET = saved
})

const decode = (link: string) => JSON.parse(Buffer.from(link.split('.')[0], 'base64url').toString('utf8')) as unknown[]

describe('signed confirmation PDF link', () => {
  it('reads back record, expiry, language and mask while it is fresh, and matches only its own reference', () => {
    const link = signPdfLink(TOKEN_A, claim)
    const parts = checkPdfLink(TOKEN_A, link, 1_000_000)
    expect(parts).toMatchObject({ rid: claim.rid, exp: claim.exp, lang: 'ml', masked: false })
    expect(linkMatchesRef(TOKEN_A, parts!, claim.ref)).toBe(true)
    expect(linkMatchesRef(TOKEN_A, parts!, 'ZZZZ-ZZZZ-ZZZZ')).toBe(false)
  })

  it('does not carry the reference in readable form (bug found in review)', () => {
    const link = signPdfLink(TOKEN_A, claim)
    expect(link).not.toContain(claim.ref)
    expect(Buffer.from(link.split('.')[0], 'base64url').toString('utf8')).not.toContain('ABCD')
    expect(decode(link)).toHaveLength(5)
  })

  it('is dead once it expires', () => {
    const link = signPdfLink(TOKEN_A, claim)
    expect(checkPdfLink(TOKEN_A, link, claim.exp)).toBeNull()
    expect(checkPdfLink(TOKEN_A, link, claim.exp + 1)).toBeNull()
  })

  it('does not work under another form’s token, nor for another form’s reference', () => {
    const link = signPdfLink(TOKEN_A, claim)
    expect(checkPdfLink(TOKEN_B, link, 1_000_000)).toBeNull()
    const parts = checkPdfLink(TOKEN_A, link, 1_000_000)!
    expect(linkMatchesRef(TOKEN_B, parts, claim.ref)).toBe(false)
  })

  it('cannot be changed: a new record, expiry, language, mask or tag breaks the signature', () => {
    const link = signPdfLink(TOKEN_A, claim)
    const [payload, mac] = link.split('.')
    const parts = decode(link)
    for (const [i, v] of [[0, claim.rid.replace('1111', '9999')], [1, claim.exp + 10 ** 9], [2, 'hi'], [3, 'x'.repeat(String(parts[3]).length)], [4, true]] as const) {
      const forged = [...parts]
      forged[i] = v
      expect(checkPdfLink(TOKEN_A, `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`, 1_000_000)).toBeNull()
    }
    expect(checkPdfLink(TOKEN_A, `${payload}.${'x'.repeat(mac.length)}`, 1_000_000)).toBeNull()
  })

  it('refuses junk without throwing', () => {
    for (const bad of [undefined, null, 5, '', '.', 'a.b.c', 'x'.repeat(500), '!!!.???']) {
      expect(checkPdfLink(TOKEN_A, bad, 1_000_000)).toBeNull()
    }
  })

  it('lives one hour', () => {
    expect(PDF_LINK_TTL_MS).toBe(3_600_000)
  })
})

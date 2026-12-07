import { describe, expect, it } from 'vitest'
import { whenLabel } from './alert-time'
import {
  ALERT_KINDS, KIND_GROUPS, KIND_INFO, cleanLine, kindEnabled, kindsToStored, linkStatusOf, maskPhones, parseKinds, relativeLink,
} from './member-alerts'

describe('kinds', () => {
  it('everything is on when nothing is stored', () => {
    expect(Object.values(parseKinds({}))).toEqual(ALERT_KINDS.map(() => true))
    expect(parseKinds(null).reminder).toBe(true)
    expect(parseKinds([]).reminder).toBe(true)
  })

  it('only an explicit false switches a kind off, and "system" can never be switched off', () => {
    const k = parseKinds({ reminder: false, system: false, lead_assigned: 'no', nonsense: false })
    expect(k.reminder).toBe(false)
    expect(k.system).toBe(true)
    expect(k.lead_assigned).toBe(true)
  })

  it('stores only the kinds that are off', () => {
    expect(kindsToStored({ reminder: false, lead_assigned: true, system: false })).toEqual({ reminder: false })
    expect(kindEnabled({ reminder: false }, 'reminder')).toBe(false)
    expect(kindEnabled({ reminder: false }, 'lead_assigned')).toBe(true)
  })

  it('every kind has a label and the settings groups only name known kinds', () => {
    for (const k of ALERT_KINDS) expect(KIND_INFO[k].label.length).toBeGreaterThan(3)
    for (const g of KIND_GROUPS) for (const k of g.kinds) expect(ALERT_KINDS).toContain(k)
  })
})

describe('relativeLink', () => {
  it('accepts a path inside the app', () => {
    expect(relativeLink('/leads/abc')).toBe('/leads/abc')
    expect(relativeLink('/inbox?c=1&x=2')).toBe('/inbox?c=1&x=2')
  })
  it('refuses addresses, protocol-relative links, backslashes and junk', () => {
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil', 'leads/1', '', ' ', null, 5, '/a b', '/a<script>', 'javascript:alert(1)', '/' + 'a'.repeat(400)]) {
      expect(relativeLink(bad as unknown)).toBeNull()
    }
  })
})

describe('maskPhones', () => {
  it('shortens phone numbers to the last four digits', () => {
    expect(maskPhones('Call +91 98470 12345 now')).toBe('Call …2345 now')
    expect(maskPhones('9847012345')).toBe('…2345')
    expect(maskPhones('919847012345 asked')).toBe('…2345 asked')
  })
  it('leaves dates, times and short numbers alone', () => {
    expect(maskPhones('On 2026-12-07 at 10:30, 3 chats, 120 leads')).toBe('On 2026-12-07 at 10:30, 3 chats, 120 leads')
  })
})

describe('cleanLine', () => {
  it('is single-line and bounded', () => {
    expect(cleanLine('a\n\nb\tc\u0007', 50)).toBe('a b c')
    expect(cleanLine('x'.repeat(100), 10)).toHaveLength(10)
    expect(cleanLine(undefined, 10)).toBe('')
  })
})

describe('linkStatusOf', () => {
  const now = new Date('2026-12-07T10:00:00Z')
  const soon = new Date('2026-12-07T10:10:00Z')
  const past = new Date('2026-12-07T09:50:00Z')
  it('is linked, waiting, expired or not linked', () => {
    expect(linkStatusOf(null, now)).toBe('not_linked')
    expect(linkStatusOf({ verified_at: now, code_hash: null, code_expires_at: null }, now)).toBe('linked')
    expect(linkStatusOf({ verified_at: null, code_hash: 'h', code_expires_at: soon }, now)).toBe('waiting')
    expect(linkStatusOf({ verified_at: null, code_hash: 'h', code_expires_at: past }, now)).toBe('expired')
    expect(linkStatusOf({ verified_at: null, code_hash: null, code_expires_at: null }, now)).toBe('not_linked')
  })
})

describe('whenLabel', () => {
  const now = new Date('2026-12-07T10:00:00Z')
  it('reads as time ago for the first day, then as the business day', () => {
    expect(whenLabel('2026-12-07T09:59:40Z', '7 December 2026', now)).toBe('Just now')
    expect(whenLabel('2026-12-07T09:55:00Z', '7 December 2026', now)).toBe('5 min ago')
    expect(whenLabel('2026-12-07T07:00:00Z', '7 December 2026', now)).toBe('3 h ago')
    expect(whenLabel('2026-12-05T07:00:00Z', '5 December 2026', now)).toBe('5 December 2026')
    expect(whenLabel('not a date', null, now)).toBe('')
  })
})

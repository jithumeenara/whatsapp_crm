import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (review of 6677d63, 2026-11-29): Instagram/Messenger contacts keep
 * Meta's id in `phone` (webhooks: phone = igsid / psid). isAnonymousVisitor
 * only knew the email:/web:/tg: placeholders, so every IG/FB contact looked
 * reachable — the "ask once for a WhatsApp number" feature never ran.
 */

const h = vi.hoisted(() => ({ contact: null as null | Record<string, string | null> }))
vi.mock('@/lib/db', () => ({ prisma: { contact: { findUnique: async () => h.contact } } }))

import { isAnonymousVisitor } from './update-field'

beforeEach(() => { h.contact = null })

describe('isAnonymousVisitor', () => {
  it('an Instagram contact whose phone is its IGSID cannot be called', async () => {
    h.contact = { phone: '17841400000000001', instagram_id: '17841400000000001', facebook_id: null, alternate_phone: null }
    expect(await isAnonymousVisitor('c1')).toBe(true)
  })
  it('a Messenger contact whose phone is its PSID cannot be called', async () => {
    h.contact = { phone: '6500000000000001', instagram_id: null, facebook_id: '6500000000000001', alternate_phone: null }
    expect(await isAnonymousVisitor('c1')).toBe(true)
  })
  it('once they typed a number, they can be called (and are never asked again)', async () => {
    h.contact = { phone: '17841400000000001', instagram_id: '17841400000000001', facebook_id: null, alternate_phone: '+919876543210' }
    expect(await isAnonymousVisitor('c1')).toBe(false)
  })
  it('an Instagram contact merged into a WhatsApp contact has a real phone', async () => {
    h.contact = { phone: '919876543210', instagram_id: '17841400000000001', facebook_id: null, alternate_phone: null }
    expect(await isAnonymousVisitor('c1')).toBe(false)
  })
  it('website visitors as before', async () => {
    h.contact = { phone: 'web:abc', instagram_id: null, facebook_id: null, alternate_phone: null }
    expect(await isAnonymousVisitor('c1')).toBe(true)
  })
})

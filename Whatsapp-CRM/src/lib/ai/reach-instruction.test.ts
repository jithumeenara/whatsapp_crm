import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Owner's request (2026-11-29): Instagram/Messenger give no phone number,
 * so a good lead there could never be called. The assistant now asks once
 * for a WhatsApp number (and offers a WhatsApp link) when they show
 * interest, exactly as a website visitor is handled.
 */

const h = vi.hoisted(() => ({ config: null as null | { phone_number_id: string; access_token: string }, metaCalls: 0, display: '+91 91883 18031' }))
vi.mock('@/lib/db', () => ({ prisma: { whatsAppConfig: { findFirst: async () => h.config } } }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ verifyPhoneNumber: async () => { h.metaCalls++; return { display_phone_number: h.display } } }))

import { anonymousInstruction, asksForNumber, businessWhatsAppLink, clearWhatsAppLinkCache } from './reach-instruction'

beforeEach(() => { h.config = { phone_number_id: 'p1', access_token: 't' }; h.metaCalls = 0; h.display = '+91 91883 18031'; clearWhatsAppLinkCache() })

describe('which channels ask for a number', () => {
  it('website, Instagram and Messenger do; WhatsApp and SMS already have one', () => {
    expect(['website', 'instagram', 'facebook'].map(asksForNumber)).toEqual([true, true, true])
    expect(['whatsapp', 'sms', 'telegram', null].map(asksForNumber)).toEqual([false, false, false, false])
  })
})

describe('anonymousInstruction', () => {
  it('Instagram: answer first, ask once for the WhatsApp number on interest, offer the link', () => {
    const text = anonymousInstruction('instagram', 'https://wa.me/919188318031')
    expect(text).toContain('Instagram')
    expect(text).toMatch(/answer their question first/i)
    expect(text).toMatch(/ask once for their WhatsApp number/i)
    expect(text).toContain('https://wa.me/919188318031')
    expect(text).toMatch(/at most once/i)
    expect(text).toContain('save_my_details')
  })
  it('Messenger without a WhatsApp number connected: asks for the number, no link', () => {
    const text = anonymousInstruction('facebook', null)
    expect(text).toContain('Messenger')
    expect(text).not.toContain('wa.me')
  })
  it('website keeps its own instruction', () => {
    expect(anonymousInstruction('website', 'https://wa.me/1')).toMatch(/WEBSITE VISITOR/)
  })
})

describe('businessWhatsAppLink', () => {
  it('builds wa.me from the connected number, and asks Meta once per account', async () => {
    expect(await businessWhatsAppLink('acc')).toBe('https://wa.me/919188318031')
    await businessWhatsAppLink('acc')
    expect(h.metaCalls).toBe(1)
  })
  it('no connected WhatsApp number: no link, no crash', async () => {
    h.config = null
    expect(await businessWhatsAppLink('acc2')).toBeNull()
  })
})

describe('the pipeline uses it', () => {
  it('Instagram/Messenger customers without a number are treated like website visitors', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/customer-pipeline.ts'), 'utf8')
    expect(src).toContain('asksForNumber(args.currentChannel)')
    expect(src).toContain('anonymousInstruction(')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Comment → WhatsApp bridge: code format, reuse, single use, expiry, scoping,
// merge vs conflict, and never throwing.

type Code = { id: string; account_id: string; code: string; channel: 'instagram' | 'facebook'; comment_id: string; from_id: string; source_contact_id: string | null; used_at: number | null; expires_at: number; linked: string | null }
type C = { id: string; account_id: string; name: string | null; instagram_id: string | null; facebook_id: string | null; merged_into_contact_id: string | null; phone?: string | null }

const h = vi.hoisted(() => ({
  codes: [] as Code[],
  contacts: [] as C[],
  link: 'https://wa.me/919999900000' as string | null,
  notes: [] as Array<Record<string, unknown>>,
  merges: [] as Array<Record<string, unknown>>,
  now: 1_000_000,
  fail: false,
  mergeFails: false,
}))

vi.mock('@/lib/ai/reach-instruction', () => ({ businessWhatsAppLink: async () => h.link }))
vi.mock('@/lib/contacts/merge', () => ({ mergeContacts: async (a: Record<string, unknown>) => { if (h.mergeFails) throw new Error('merge refused'); h.merges.push(a) } }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...v: unknown[]) => {
      if (h.fail) throw new Error('db down')
      const sql = strings.join('?')
      if (sql.includes('SELECT code FROM wa_bridge_codes')) {
        return h.codes.filter((c) => c.account_id === v[0] && c.comment_id === v[1] && !c.used_at && c.expires_at > h.now).map((c) => ({ code: c.code }))
      }
      if (sql.includes('FROM social_comments')) {
        return v[1] === 'acc-1' ? [{ channel: 'instagram', from_id: 'ig-1', contact_id: 'ig-contact' }] : []
      }
      if (sql.includes('INSERT INTO wa_bridge_codes')) {
        const [acc, code, channel, comment, from, src] = v as string[]
        if (h.codes.some((c) => c.code === code)) return []
        h.codes.push({ id: `id-${h.codes.length}`, account_id: acc, code, channel: channel as 'instagram', comment_id: comment, from_id: from, source_contact_id: src, used_at: null, expires_at: h.now + 14 * 86400_000, linked: null })
        return [{ code }]
      }
      if (sql.includes('UPDATE wa_bridge_codes SET used_at')) {
        const [code, acc] = v as string[]
        const c = h.codes.find((x) => x.code === code && x.account_id === acc && !x.used_at && x.expires_at > h.now)
        if (!c) return []
        c.used_at = h.now
        return [{ id: c.id, channel: c.channel, from_id: c.from_id, source_contact_id: c.source_contact_id }]
      }
      return []
    },
    $executeRaw: async (strings: TemplateStringsArray, ...v: unknown[]) => {
      if (strings.join('?').includes('SET linked_contact_id')) { const c = h.codes.find((x) => x.id === v[1]); if (c) c.linked = v[0] as string }
      if (strings.join('?').includes('SET used_at = NULL')) { const c = h.codes.find((x) => x.id === v[0] && x.account_id === v[1] && !x.linked); if (c) c.used_at = null }
      return 1
    },
    contact: {
      findFirst: async (q: { where: Record<string, unknown> }) => {
        const w = q.where
        return h.contacts.find((c) => c.account_id === w.account_id && (w.id ? c.id === w.id : true) && (w.instagram_id ? c.instagram_id === w.instagram_id : true) && (w.facebook_id ? c.facebook_id === w.facebook_id : true)) ?? null
      },
      updateMany: async (q: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const c = h.contacts.find((x) => x.id === q.where.id && x.account_id === q.where.account_id)
        if (c) Object.assign(c, q.data)
        return { count: c ? 1 : 0 }
      },
    },
    profile: { findFirst: async (q: { where: { account_id: string } }) => (q.where.account_id === 'acc-1' ? { user_id: 'u-owner' } : null) },
    contactNote: { create: async (q: { data: Record<string, unknown> }) => { h.notes.push(q.data); return q.data } },
  },
}))

import { bridgeMessage, clearBridgeAttempts, consumeBridgeCode, createBridgeCode, findCodeInText, newCode } from './wa-bridge'

const contact = (o: Partial<C> & { id: string }): C => ({ account_id: 'acc-1', name: null, instagram_id: null, facebook_id: null, merged_into_contact_id: null, ...o })
const COMMENT = '11111111-2222-4333-8444-555555555555'

beforeEach(() => {
  h.codes = []; h.notes = []; h.merges = []; h.fail = false; h.mergeFails = false; h.link = 'https://wa.me/919999900000'
  h.contacts = [contact({ id: 'ig-contact', instagram_id: 'ig-1', name: 'Asha' }), contact({ id: 'wa-contact', name: 'Asha K' })]
  clearBridgeAttempts()
})

describe('code format', () => {
  it('six characters, none of the ambiguous ones, and the link carries it pre-filled', async () => {
    for (let i = 0; i < 200; i++) expect(newCode()).toMatch(/^[A-HJKMNP-Z2-9]{6}$/)
    const made = await createBridgeCode('acc-1', COMMENT)
    expect(made?.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/)
    expect(made?.link).toBe(`https://wa.me/919999900000?text=${encodeURIComponent(`My code: WA-${made!.code}`)}`)
    expect(bridgeMessage(made!.link, made!.code)).toContain(made!.link)
  })
  it('is found in a message in any letter case, never inside another word', () => {
    expect(findCodeInText('hi my code: wa-7k3qx9 thanks')).toBe('7K3QX9')
    expect(findCodeInText('xWA-7K3QX9')).toBeNull()
    expect(findCodeInText('WA-7K3QX')).toBeNull()
    expect(findCodeInText('hello')).toBeNull()
  })
  it('one active code per comment: asked twice, the same code; no WhatsApp number: null', async () => {
    const a = await createBridgeCode('acc-1', COMMENT)
    const b = await createBridgeCode('acc-1', COMMENT)
    expect(b?.code).toBe(a?.code)
    expect(h.codes).toHaveLength(1)
    h.link = null
    expect(await createBridgeCode('acc-1', 'other-comment')).toBeNull()
    expect(h.codes).toHaveLength(1)
  })
  it('another workspace’s comment gets no code', async () => {
    expect(await createBridgeCode('acc-2', COMMENT)).toBeNull()
  })
})

describe('using the code', () => {
  it('links by merging into the WhatsApp contact and leaves a note; the code records who', async () => {
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `My code: WA-${made.code}`)).toBe('linked')
    expect(h.merges[0]).toMatchObject({ accountId: 'acc-1', survivorId: 'wa-contact', mergedId: 'ig-contact' })
    expect(h.notes[0]).toMatchObject({ contact_id: 'wa-contact', note_text: 'Linked with Instagram (Asha) by code.' })
    expect(h.codes[0].linked).toBe('wa-contact')
  })
  it('twice is once: the second use does nothing', async () => {
    const made = (await createBridgeCode('acc-1', COMMENT))!
    const text = `WA-${made.code}`
    const [a, b] = await Promise.all([consumeBridgeCode('acc-1', 'wa-contact', text), consumeBridgeCode('acc-1', 'wa-contact', text)])
    expect([a, b].sort()).toEqual(['linked', 'none'])
    expect(h.merges).toHaveLength(1)
  })
  it('an expired code does nothing', async () => {
    const made = (await createBridgeCode('acc-1', COMMENT))!
    h.now += 15 * 86400_000
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('none')
    expect(h.merges).toHaveLength(0)
  })
  it('another workspace cannot use the code', async () => {
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-2', 'wa-contact', `WA-${made.code}`)).toBe('none')
    expect(h.codes[0].used_at).toBeNull()
  })
  it('an unknown code is ignored; guessing is capped per contact', async () => {
    for (let i = 0; i < 10; i++) expect(await consumeBridgeCode('acc-1', 'wa-contact', 'WA-AAAAAA')).toBe('none')
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('none')
    expect(h.codes[0].used_at).toBeNull()
  })
  it('a WhatsApp contact already tied to a different Instagram account is not merged', async () => {
    h.contacts[1].instagram_id = 'ig-OTHER'
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('conflict')
    expect(h.merges).toHaveLength(0)
    expect(h.notes[0].note_text).toMatch(/not merged/)
  })
  it('the same Instagram account already on the WhatsApp contact: simply linked', async () => {
    h.contacts[1].instagram_id = 'ig-1'
    h.contacts.shift()
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('linked')
    expect(h.merges).toHaveLength(0)
  })
  it('the social contact never existed: the WhatsApp contact takes the id', async () => {
    h.contacts.shift()
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('linked')
    expect(h.contacts[0].instagram_id).toBe('ig-1')
  })
  it('never throws, even when the database is down', async () => {
    h.fail = true
    expect(await consumeBridgeCode('acc-1', 'wa-contact', 'WA-ABCDEF')).toBe('error')
  })
  it('text without a code is ignored without touching the database', async () => {
    h.fail = true
    expect(await consumeBridgeCode('acc-1', 'wa-contact', 'Hello, fees?')).toBe('none')
  })
})

describe('review fixes', () => {
  it('a merge that fails gives the code back, so the next message with it still links', async () => {
    const made = (await createBridgeCode('acc-1', COMMENT))!
    h.mergeFails = true
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `My code: WA-${made.code}`)).toBe('error')
    h.mergeFails = false
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `My code: WA-${made.code}`)).toBe('linked')
    expect(h.merges).toHaveLength(1)
  })
  it('two different real phone numbers are never merged', async () => {
    h.contacts = [contact({ id: 'ig-contact', instagram_id: 'ig-1', phone: '+919876500001' }), contact({ id: 'wa-contact', phone: '+919876500002' })]
    const made = (await createBridgeCode('acc-1', COMMENT))!
    expect(await consumeBridgeCode('acc-1', 'wa-contact', `WA-${made.code}`)).toBe('conflict')
    expect(h.merges).toHaveLength(0)
  })
})

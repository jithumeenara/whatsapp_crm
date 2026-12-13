import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan 1b, item 1 (2026-12-13): the "continue on WhatsApp"
 * link the AI offers in an Instagram / Messenger chat was a plain wa.me
 * link, so a customer who followed it became a second contact and a second
 * lead. It now carries the same one-time code as the comment bridge, made
 * for that chat's contact, so consumeBridgeCode joins the two.
 */
type Code = { account_id: string; code: string; channel: string; comment_id: string | null; from_id: string; source_contact_id: string | null; used: boolean }
type C = { id: string; account_id: string; instagram_id: string | null; facebook_id: string | null; phone?: string | null; alternate_phone?: string | null; name?: string | null; merged_into_contact_id?: string | null }

const h = vi.hoisted(() => ({
  codes: [] as Code[],
  contacts: [] as C[],
  link: 'https://wa.me/919999900000' as string | null,
  fail: false,
  claim: null as null | { id: string; channel: string; from_id: string; source_contact_id: string | null; comment_id: string | null },
  merges: [] as unknown[],
  notes: [] as { contact_id: string; note_text: string }[],
}))

vi.mock('@/lib/ai/reach-instruction', () => ({ businessWhatsAppLink: async () => h.link }))
vi.mock('@/lib/contacts/merge', () => ({ mergeContacts: async (a: unknown) => { h.merges.push(a) } }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...v: unknown[]) => {
      if (h.fail) throw new Error('db down')
      const sql = strings.join('?')
      if (sql.includes('SELECT code FROM wa_bridge_codes') && sql.includes('comment_id IS NULL')) {
        const [acc, contact, channel] = v as string[]
        return h.codes.filter((c) => c.account_id === acc && c.source_contact_id === contact && c.channel === channel && c.comment_id === null && !c.used).map((c) => ({ code: c.code }))
      }
      if (sql.includes('INSERT INTO wa_bridge_codes')) {
        const [acc, code, channel, from, src] = v as string[]
        if (!sql.includes('NULL')) throw new Error('a DM code must have no comment')
        h.codes.push({ account_id: acc, code, channel, comment_id: null, from_id: from, source_contact_id: src, used: false })
        return [{ code }]
      }
      if (sql.includes('UPDATE wa_bridge_codes SET used_at = now()')) {
        const c = h.claim
        h.claim = null
        return c ? [c] : []
      }
      return []
    },
    $executeRaw: async () => 1,
    profile: { findFirst: async () => ({ user_id: 'owner-1' }) },
    contactNote: { create: async (q: { data: { contact_id: string; note_text: string } }) => { h.notes.push(q.data); return q.data } },
    contact: {
      findFirst: async (q: { where: Record<string, unknown> }) =>
        h.contacts.find((c) => c.account_id === q.where.account_id && Object.entries(q.where).every(([k, v]) => k === 'account_id' || (c as Record<string, unknown>)[k] === v)) ?? null,
      updateMany: async (q: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0
        for (const c of h.contacts) {
          if (Object.entries(q.where).every(([k, v]) => ((c as Record<string, unknown>)[k] ?? null) === v)) { Object.assign(c, q.data); count++ }
        }
        return { count }
      },
    },
  },
}))

const { createDmBridgeCode, socialWhatsAppLink, consumeBridgeCode, clearBridgeAttempts } = await import('./wa-bridge')

beforeEach(() => {
  h.codes = []
  h.contacts = [
    { id: 'ig-contact', account_id: 'acc-1', instagram_id: 'ig-777', facebook_id: null },
    { id: 'fb-contact', account_id: 'acc-1', instagram_id: null, facebook_id: 'fb-555' },
  ]
  h.link = 'https://wa.me/919999900000'
  h.fail = false
  h.claim = null
  h.merges = []
  h.notes = []
  clearBridgeAttempts()
})

describe('a coded WhatsApp link from an Instagram / Messenger chat', () => {
  it('Instagram: a code made for this contact, with no comment, inside the wa.me link', async () => {
    const out = await createDmBridgeCode('acc-1', 'ig-contact', 'instagram')
    expect(out).not.toBeNull()
    expect(out!.link).toBe(`https://wa.me/919999900000?text=${encodeURIComponent(`My code: WA-${out!.code}`)}`)
    expect(h.codes).toEqual([{ account_id: 'acc-1', code: out!.code, channel: 'instagram', comment_id: null, from_id: 'ig-777', source_contact_id: 'ig-contact', used: false }])
  })

  it('Messenger uses the Facebook id', async () => {
    await createDmBridgeCode('acc-1', 'fb-contact', 'facebook')
    expect(h.codes[0]).toMatchObject({ channel: 'facebook', from_id: 'fb-555', source_contact_id: 'fb-contact' })
  })

  it('the same chat gets the same code, not a new one every reply', async () => {
    const a = await createDmBridgeCode('acc-1', 'ig-contact', 'instagram')
    const b = await createDmBridgeCode('acc-1', 'ig-contact', 'instagram')
    expect(b!.code).toBe(a!.code)
    expect(h.codes).toHaveLength(1)
  })

  it('another workspace\'s contact gets nothing', async () => {
    expect(await createDmBridgeCode('acc-2', 'ig-contact', 'instagram')).toBeNull()
    expect(h.codes).toEqual([])
  })

  it('a contact without that channel\'s id gets nothing', async () => {
    expect(await createDmBridgeCode('acc-1', 'fb-contact', 'instagram')).toBeNull()
  })

  it('no WhatsApp number connected: nothing', async () => {
    h.link = null
    expect(await createDmBridgeCode('acc-1', 'ig-contact', 'instagram')).toBeNull()
  })
})

describe('socialWhatsAppLink (what the AI is given to offer)', () => {
  it('is the coded link when a code can be made', async () => {
    expect(await socialWhatsAppLink('acc-1', 'ig-contact', 'instagram')).toContain('?text=My%20code%3A%20WA-')
  })

  it('falls back to the plain link when the code cannot be made, and never throws', async () => {
    h.fail = true
    expect(await socialWhatsAppLink('acc-1', 'ig-contact', 'instagram')).toBe('https://wa.me/919999900000')
  })

  it('no contact: the plain link', async () => {
    expect(await socialWhatsAppLink('acc-1', null, 'instagram')).toBe('https://wa.me/919999900000')
  })
})

describe('the AI is given the coded link', () => {
  it('customer-pipeline offers socialWhatsAppLink, not the plain link', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/ai/customer-pipeline.ts'), 'utf8')
    expect(src).toContain('socialWhatsAppLink(args.accountId, args.contactId')
    expect(src).not.toContain('await businessWhatsAppLink(args.accountId)')
  })
})

/**
 * Security review M2 (2026-12-14): a DM link can be forwarded. A friend who
 * taps it writes from their own WhatsApp number carrying the code, and the
 * code joined the Instagram person with the friend for good. The owner chose
 * "hint only": a DM code never joins two contacts on its own — it leaves
 * notes and the "may be the same person" hint, and staff join by hand.
 */
describe('using a DM code on WhatsApp (hint only, never an automatic join)', () => {
  const dmClaim = () => ({ id: 'code-1', channel: 'instagram', from_id: 'ig-777', source_contact_id: 'ig-contact', comment_id: null })
  const contact = (id: string) => h.contacts.find((c) => c.id === id)!

  beforeEach(() => {
    h.contacts.push({ id: 'wa-contact', account_id: 'acc-1', instagram_id: null, facebook_id: null, phone: '+919876543210', name: 'Friend' })
  })

  it('does not merge the two contacts', async () => {
    h.claim = dmClaim()
    const out = await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')
    expect(h.merges).toEqual([])
    expect(out).toBe('suggested')
  })

  it('does not hand the Instagram id to the WhatsApp contact', async () => {
    h.claim = dmClaim()
    await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')
    expect(contact('wa-contact').instagram_id).toBeNull()
  })

  it('puts the WhatsApp number on the Instagram contact as its other number, so the hint shows on both', async () => {
    h.claim = dmClaim()
    await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')
    expect(contact('ig-contact').alternate_phone).toBe('+919876543210')
  })

  it('leaves a note on both contacts', async () => {
    h.claim = dmClaim()
    await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')
    expect(h.notes.map((n) => n.contact_id).sort()).toEqual(['ig-contact', 'wa-contact'])
  })

  it('never overwrites an other number the Instagram contact already has', async () => {
    contact('ig-contact').alternate_phone = '+911111111111'
    h.claim = dmClaim()
    await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')
    expect(contact('ig-contact').alternate_phone).toBe('+911111111111')
  })

  it('a comment code still joins as before', async () => {
    h.claim = { ...dmClaim(), id: 'code-2', comment_id: 'comment-1' }
    expect(await consumeBridgeCode('acc-1', 'wa-contact', 'My code: WA-ABCDEF')).toBe('linked')
    expect(h.merges).toHaveLength(1)
  })
})

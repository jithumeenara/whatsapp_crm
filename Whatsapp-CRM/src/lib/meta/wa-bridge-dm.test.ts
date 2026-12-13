import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Human-like AI plan 1b, item 1 (2026-12-13): the "continue on WhatsApp"
 * link the AI offers in an Instagram / Messenger chat was a plain wa.me
 * link, so a customer who followed it became a second contact and a second
 * lead. It now carries the same one-time code as the comment bridge, made
 * for that chat's contact, so consumeBridgeCode joins the two.
 */
type Code = { account_id: string; code: string; channel: string; comment_id: string | null; from_id: string; source_contact_id: string | null; used: boolean }
type C = { id: string; account_id: string; instagram_id: string | null; facebook_id: string | null }

const h = vi.hoisted(() => ({
  codes: [] as Code[],
  contacts: [] as C[],
  link: 'https://wa.me/919999900000' as string | null,
  fail: false,
}))

vi.mock('@/lib/ai/reach-instruction', () => ({ businessWhatsAppLink: async () => h.link }))
vi.mock('@/lib/contacts/merge', () => ({ mergeContacts: async () => {} }))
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
      return []
    },
    contact: {
      findFirst: async (q: { where: { id: string; account_id: string } }) =>
        h.contacts.find((c) => c.id === q.where.id && c.account_id === q.where.account_id) ?? null,
    },
  },
}))

const { createDmBridgeCode, socialWhatsAppLink } = await import('./wa-bridge')

beforeEach(() => {
  h.codes = []
  h.contacts = [
    { id: 'ig-contact', account_id: 'acc-1', instagram_id: 'ig-777', facebook_id: null },
    { id: 'fb-contact', account_id: 'acc-1', instagram_id: null, facebook_id: 'fb-555' },
  ]
  h.link = 'https://wa.me/919999900000'
  h.fail = false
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

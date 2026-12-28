/**
 * Comment → WhatsApp bridge. A private reply to an Instagram/Facebook comment
 * can offer "Continue on WhatsApp": a wa.me link with a one-time code already
 * typed in ("My code: WA-7K3QX9"). When that person writes to the business on
 * WhatsApp carrying the code, their social contact and their WhatsApp contact
 * become one person — one history, and the 24-hour social window stops
 * mattering.
 *
 * The link is made by the code the person carries, NEVER by a typed phone
 * number. A code is single use (atomic claim), expires after 14 days, is
 * scoped to its workspace, and an unknown code is ignored. A WhatsApp contact
 * already tied to a different Instagram/Facebook account is never merged.
 * Nothing here throws.
 */

import { randomInt } from 'node:crypto'
import { prisma } from '@/lib/db'
import { businessWhatsAppLink } from '@/lib/ai/reach-instruction'

/** No I, L, O, 0 or 1 — nothing that is mistaken for something else. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'.replace(/[^A-Z2-9]/g, '')
export const CODE_LENGTH = 6
export const CODE_PATTERN = /\bWA-([A-Z2-9]{6})\b/i

export function newCode(): string {
  let s = ''
  for (let i = 0; i < CODE_LENGTH; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return s
}

export function findCodeInText(text: string): string | null {
  const m = CODE_PATTERN.exec(text ?? '')
  return m ? m[1].toUpperCase() : null
}

/** The pre-filled message inside the wa.me link. */
export function prefilledText(code: string): string {
  return `My code: WA-${code}`
}

/**
 * The code for one comment, or null when the business has no WhatsApp number
 * (nothing to link to). One active code per comment — reused if it exists.
 */
export async function createBridgeCode(accountId: string, commentId: string): Promise<{ code: string; link: string } | null> {
  const base = await businessWhatsAppLink(accountId)
  if (!base) return null
  const withLink = (code: string) => ({ code, link: `${base}?text=${encodeURIComponent(prefilledText(code))}` })

  const existing = await prisma.$queryRaw<{ code: string }[]>`
    SELECT code FROM wa_bridge_codes
    WHERE account_id = ${accountId}::uuid AND comment_id = ${commentId}::uuid AND used_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC LIMIT 1`
  if (existing[0]) return withLink(existing[0].code)

  const comment = await prisma.$queryRaw<{ channel: string; from_id: string | null; contact_id: string | null }[]>`
    SELECT channel, from_id, contact_id::text AS contact_id FROM social_comments
    WHERE id = ${commentId}::uuid AND account_id = ${accountId}::uuid AND deleted_at IS NULL`
  const c = comment[0]
  if (!c || !c.from_id || (c.channel !== 'instagram' && c.channel !== 'facebook')) return null

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode()
    const rows = await prisma.$queryRaw<{ code: string }[]>`
      INSERT INTO wa_bridge_codes (account_id, code, channel, comment_id, from_id, source_contact_id)
      VALUES (${accountId}::uuid, ${code}, ${c.channel}, ${commentId}::uuid, ${c.from_id}, ${c.contact_id}::uuid)
      ON CONFLICT (code) DO NOTHING RETURNING code`
    if (rows[0]) return withLink(code)
  }
  return null
}

/**
 * The code for one Instagram / Messenger chat (no comment), made for that
 * chat's contact — so when the "continue on WhatsApp" link the AI offers in a
 * DM is used, staff see "may be the same person" on both contacts (migration
 * 228). A chat link can be forwarded, so it never joins on its own.
 * One active code per contact and channel, reused on every reply.
 */
export async function createDmBridgeCode(
  accountId: string,
  contactId: string,
  channel: 'instagram' | 'facebook',
): Promise<{ code: string; link: string } | null> {
  const base = await businessWhatsAppLink(accountId)
  if (!base) return null
  const withLink = (code: string) => ({ code, link: `${base}?text=${encodeURIComponent(prefilledText(code))}` })

  const contact = await prisma.contact.findFirst({
    where: { id: contactId, account_id: accountId },
    select: { id: true, instagram_id: true, facebook_id: true },
  })
  const fromId = channel === 'instagram' ? contact?.instagram_id : contact?.facebook_id
  if (!contact || !fromId) return null

  const existing = await prisma.$queryRaw<{ code: string }[]>`
    SELECT code FROM wa_bridge_codes
    WHERE account_id = ${accountId}::uuid AND source_contact_id = ${contactId}::uuid AND channel = ${channel}
      AND comment_id IS NULL AND used_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC LIMIT 1`
  if (existing[0]) return withLink(existing[0].code)

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode()
    const rows = await prisma.$queryRaw<{ code: string }[]>`
      INSERT INTO wa_bridge_codes (account_id, code, channel, comment_id, from_id, source_contact_id)
      VALUES (${accountId}::uuid, ${code}, ${channel}, NULL, ${fromId}, ${contactId}::uuid)
      ON CONFLICT (code) DO NOTHING RETURNING code`
    if (rows[0]) return withLink(code)
  }
  return null
}

/**
 * The WhatsApp link the AI may offer in an Instagram / Messenger chat: the
 * coded one when it can be made, else the plain wa.me link (a database
 * without migration 228 still gets a working link). Never throws.
 */
export async function socialWhatsAppLink(
  accountId: string,
  contactId: string | null | undefined,
  channel: 'instagram' | 'facebook',
): Promise<string | null> {
  if (contactId) {
    try {
      const coded = await createDmBridgeCode(accountId, contactId, channel)
      if (coded) return coded.link
    } catch (err) {
      console.warn('[wa-bridge] DM code not made, plain link offered:', err instanceof Error ? err.message : err)
    }
  }
  return businessWhatsAppLink(accountId).catch(() => null)
}

/** The short line offered to the person. */
export function bridgeMessage(link: string, code: string, lang: 'en' | 'ml' = 'en'): string {
  void code // already inside the link; kept for a text-only fallback
  return lang === 'ml'
    ? `WhatsApp-ൽ തുടരാൻ ഇവിടെ ടാപ്പ് ചെയ്യൂ: ${link}`
    : `Continue on WhatsApp: ${link}`
}

// ── Using the code ──────────────────────────────────────────────────

/** 'suggested': a chat-link code — notes and the same-person hint, no join. */
export type BridgeResult = 'none' | 'linked' | 'suggested' | 'conflict' | 'error'

/** A person cannot guess codes by trying: at most this many per hour. */
const ATTEMPTS_PER_HOUR = 10
const attempts = new Map<string, { n: number; resetAt: number }>()
function allowAttempt(key: string, now = Date.now()): boolean {
  const e = attempts.get(key)
  if (!e || e.resetAt <= now) {
    if (attempts.size > 5000) attempts.clear()
    attempts.set(key, { n: 1, resetAt: now + 3_600_000 })
    return true
  }
  if (e.n >= ATTEMPTS_PER_HOUR) return false
  e.n++
  return true
}
/** Tests only. */
export function clearBridgeAttempts(): void { attempts.clear() }

/**
 * Called for a WhatsApp text message. Finds a code in it, claims it once, and
 * links the Instagram/Facebook contact with this WhatsApp contact.
 */
export async function consumeBridgeCode(accountId: string, waContactId: string, text: string): Promise<BridgeResult> {
  let claimedId: string | null = null
  // A code that was claimed but could not be used (error before linking)
  // goes back, so the customer's next message with it still works.
  const release = async () => {
    if (claimedId) await prisma.$executeRaw`UPDATE wa_bridge_codes SET used_at = NULL WHERE id = ${claimedId}::uuid AND account_id = ${accountId}::uuid AND linked_contact_id IS NULL`.catch(() => 0)
  }
  try {
    const code = findCodeInText(text)
    if (!code) return 'none'
    if (!allowAttempt(`${accountId}:${waContactId}`)) return 'none'

    // Twice is once: only the first caller gets a row back.
    const claimed = await prisma.$queryRaw<{ id: string; channel: 'instagram' | 'facebook'; from_id: string; source_contact_id: string | null; comment_id: string | null }[]>`
      UPDATE wa_bridge_codes SET used_at = now()
      WHERE code = ${code} AND account_id = ${accountId}::uuid AND used_at IS NULL AND expires_at > now()
      RETURNING id::text AS id, channel, from_id, source_contact_id::text AS source_contact_id, comment_id::text AS comment_id`
    const row = claimed[0]
    if (!row) return 'none'
    claimedId = row.id

    const wa = await prisma.contact.findFirst({
      where: { id: waContactId, account_id: accountId },
      select: { id: true, instagram_id: true, facebook_id: true, phone: true },
    })
    if (!wa) { await release(); return 'error' }

    const idField = row.channel === 'instagram' ? 'instagram_id' : 'facebook_id'
    const label = row.channel === 'instagram' ? 'Instagram' : 'Facebook'
    const userId = (await prisma.profile.findFirst({ where: { account_id: accountId }, orderBy: { created_at: 'asc' }, select: { user_id: true } }))?.user_id
    const note = async (contactId: string, noteText: string) => {
      if (!userId) return
      await prisma.contactNote.create({ data: { account_id: accountId, contact_id: contactId, user_id: userId, note_text: noteText } }).catch(() => {})
    }
    const markLinked = (contactId: string) =>
      prisma.$executeRaw`UPDATE wa_bridge_codes SET linked_contact_id = ${contactId}::uuid WHERE id = ${row.id}::uuid AND account_id = ${accountId}::uuid`.catch(() => 0)

    // This WhatsApp number already belongs to a different account of that kind.
    if (wa[idField] && wa[idField] !== row.from_id) {
      await note(wa.id, `A ${label} code was used here, but this contact is already linked to a different ${label} account — not merged. Check by hand if they are the same person.`)
      return 'conflict'
    }

    // The social contact: the one on the comment, or whoever holds that id here.
    let ig = row.source_contact_id
      ? await prisma.contact.findFirst({ where: { id: row.source_contact_id, account_id: accountId }, select: { id: true, name: true, merged_into_contact_id: true } })
      : null
    if (!ig) {
      ig = await prisma.contact.findFirst({
        where: { account_id: accountId, [idField]: row.from_id },
        select: { id: true, name: true, merged_into_contact_id: true },
      })
    }
    if (ig?.merged_into_contact_id) {
      ig = await prisma.contact.findFirst({ where: { id: ig.merged_into_contact_id, account_id: accountId }, select: { id: true, name: true, merged_into_contact_id: true } })
    }

    if (ig && ig.id === wa.id) {
      await markLinked(wa.id)
      return 'linked'
    }

    // A chat link (no comment) can be forwarded: whoever taps it carries the
    // code. It never joins two people on its own — the WhatsApp number goes
    // on the social contact as its other number (so "may be the same person"
    // shows on both), each gets a note, and staff join by hand.
    if (row.comment_id === null) {
      if (ig && wa.phone) {
        await prisma.contact.updateMany({ where: { id: ig.id, account_id: accountId, alternate_phone: null }, data: { alternate_phone: wa.phone } })
      }
      const why = 'could be the same person, or someone they forwarded the link to — check, then use Join if it is them.'
      await note(wa.id, `Wrote here with the WhatsApp link from a ${label} chat${ig?.name ? ` (${ig.name})` : ''}. Not joined: ${why}`)
      if (ig) await note(ig.id, `Someone wrote on WhatsApp${wa.phone ? ` (${wa.phone})` : ''} with the link from this ${label} chat. Not joined: ${why}`)
      await markLinked(wa.id)
      return 'suggested'
    }

    if (!ig) {
      // Nobody holds that id yet (never messaged us): the WhatsApp contact takes it.
      if (!wa[idField]) {
        await prisma.contact.updateMany({ where: { id: wa.id, account_id: accountId, [idField]: null }, data: { [idField]: row.from_id } })
      }
      await note(wa.id, `Linked with ${label} by code.`)
      await markLinked(wa.id)
      return 'linked'
    }

    if (!userId) { await release(); return 'error' }
    // Two different real phone numbers are two identities: the code proves who
    // wrote the comment, not that the other number is theirs. Do not merge.
    const igPhone = (await prisma.contact.findFirst({ where: { id: ig.id, account_id: accountId }, select: { phone: true, instagram_id: true, facebook_id: true } }))
    const realPhone = (c: { phone: string | null; instagram_id?: string | null; facebook_id?: string | null } | null) =>
      Boolean(c?.phone && /^\+?\d{8,15}$/.test(c.phone.replace(/[\s-]/g, '')) && c.phone !== c.instagram_id && c.phone !== c.facebook_id)
    // (A forwarded link: the holder of that Instagram id may already be the
    // first person's WhatsApp contact — never merge someone's number away.)
    if (realPhone(igPhone) && igPhone!.phone!.replace(/\D/g, '') !== (wa.phone ?? '').replace(/\D/g, '')) {
      await note(wa.id, `A ${label} code was used here, but that ${label} contact already has a different phone number — not merged. Check by hand if they are the same person.`)
      return 'conflict'
    }
    const { mergeContacts } = await import('@/lib/contacts/merge')
    await mergeContacts({ accountId, userId, consentBy: null, survivorId: wa.id, mergedId: ig.id })
    await note(wa.id, `Linked with ${label}${ig.name ? ` (${ig.name})` : ''} by code.`)
    await markLinked(wa.id)
    return 'linked'
  } catch (err) {
    console.warn('[wa-bridge] skipped:', err instanceof Error ? err.message : err)
    await release()
    return 'error'
  }
}

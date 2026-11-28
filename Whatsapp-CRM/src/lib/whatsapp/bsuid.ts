/**
 * WhatsApp business-scoped user IDs (BSUID) and usernames (Meta, 2026).
 *
 * Source: https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 * and the system-message reference
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/system
 *
 * Fields used, as Meta documents them:
 *   value.contacts[].wa_id            "16505551234" — omitted when the phone can't be shared
 *   value.contacts[].user_id          "US.13491208655302741918" — the BSUID
 *   value.contacts[].profile.username "pablomorales" — only when the customer adopted one
 *   value.messages[].from             phone; "can be omitted when the phone number can't be included"
 *   value.messages[].from_user_id     the BSUID of the sender
 *   messages[].system.type            "user_changed_number" | "user_changed_user_id"
 *   messages[].system.wa_id           user_changed_number: the NEW number ("User … changed
 *                                     from 16505551234 to 12195555358" → wa_id "12195555358",
 *                                     while messages[].from is the OLD number "16505551234")
 *   messages[].system.user_id         the new BSUID
 *   messages[].system.previous_user_id the old BSUID
 *
 * BSUID format: "two-letter ISO 3166 alpha-2 country code, a period, then up to
 * 128 alphanumeric characters" (parent ids insert "ENT."). Username: "3-35
 * characters", "English letters (a-z), digits (0-9), period (.) and underscore (_)".
 *
 * The columns (contacts.wa_user_id / wa_username, migration 186) are not in
 * prisma/schema.prisma: every read and write here is raw SQL that fails soft,
 * so a server without the migration keeps taking messages. Nothing here
 * throws, merges or deletes.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { normalizePhone, phonesMatch } from '@/lib/whatsapp/phone-utils'

/** Letters, digits, dot, dash, underscore; capped well above Meta's
 *  "CC." + 128 so a future prefix still fits, but junk does not. */
const USER_ID_RE = /^[A-Za-z0-9._-]{3,160}$/
/** Meta allows 3–35 of letters/digits/._ — cap 40 for headroom. */
const USERNAME_RE = /^[A-Za-z0-9._]{3,40}$/

export function validUserId(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return USER_ID_RE.test(s) ? s : null
}

export function validUsername(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return USERNAME_RE.test(s) ? s : null
}

export interface Bsuid {
  userId: string
  username: string | null
}

/** Phone (digits, from contacts[].wa_id) → { userId, username }. Contacts
 *  with no phone or no valid BSUID are left out. */
export function bsuidFromWebhook(value: unknown): Map<string, Bsuid> {
  const out = new Map<string, Bsuid>()
  const contacts = (value as { contacts?: unknown } | null | undefined)?.contacts
  if (!Array.isArray(contacts)) return out
  for (const c of contacts) {
    if (!c || typeof c !== 'object') continue
    const row = c as { wa_id?: unknown; user_id?: unknown; username?: unknown; profile?: { username?: unknown } | null }
    const phone = typeof row.wa_id === 'string' ? normalizePhone(row.wa_id) : ''
    const userId = validUserId(row.user_id)
    if (!phone || !userId) continue
    // Meta documents it under profile; one example shows it beside user_id.
    const username = validUsername(row.profile?.username) ?? validUsername(row.username)
    out.set(phone, { userId, username })
  }
  return out
}

const warned = new Set<string>()
function softFail(label: string, err: unknown) {
  if (warned.has(label)) return
  warned.add(label)
  console.warn(`[bsuid] ${label} skipped:`, err instanceof Error ? err.message : err)
}

/** Logged once per process: a customer with a username and no phone wrote
 *  in. Not stored yet — sending to BSUID-only customers is a later step. */
export function warnBsuidOnlyOnce() {
  if (warned.has('bsuid-only')) return
  warned.add('bsuid-only')
  console.warn('[bsuid] a message arrived with a BSUID but no phone number; not stored yet (BSUID-only customers are not supported).')
}

/** Remember the BSUID (and username) on a contact. Never replaces a
 *  different BSUID already stored; the username only follows a matching
 *  BSUID. Returns true when a row changed. Never throws. */
export async function rememberBsuid(
  accountId: string,
  contactId: string,
  userId: string,
  username: string | null,
): Promise<boolean> {
  const id = validUserId(userId)
  if (!id || !accountId || !contactId) return false
  const name = validUsername(username)
  try {
    const n = await prisma.$executeRaw(Prisma.sql`
      UPDATE contacts
         SET wa_user_id = COALESCE(wa_user_id, ${id}),
             wa_username = COALESCE(${name}, wa_username)
       WHERE id = ${contactId}::uuid
         AND account_id = ${accountId}::uuid
         AND (wa_user_id IS NULL OR wa_user_id = ${id})`)
    return Number(n) > 0
  } catch (err) {
    // Missing column (no migration) or the id already on another contact.
    softFail('rememberBsuid', err)
    return false
  }
}

/** The contact in this workspace holding this BSUID, or null. Never throws. */
export async function contactByBsuid(accountId: string, userId: string): Promise<string | null> {
  const id = validUserId(userId)
  if (!id || !accountId) return null
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM contacts
       WHERE account_id = ${accountId}::uuid AND wa_user_id = ${id}
       LIMIT 1`)
    return rows?.[0]?.id ?? null
  } catch (err) {
    softFail('contactByBsuid', err)
    return null
  }
}

/** Contacts in this workspace whose phone is this number (same suffix rule
 *  as the inbound lookup). */
async function contactsWithPhone(accountId: string, phone: string, liveOnly: boolean) {
  const digits = normalizePhone(phone)
  if (!digits) return []
  const suffix = digits.length >= 8 ? digits.slice(-8) : digits
  const rows = await prisma.contact.findMany({
    where: {
      account_id: accountId,
      phone: { endsWith: suffix },
      ...(liveOnly ? { merged_into_contact_id: null } : {}),
    },
    select: { id: true, phone: true },
  })
  return (rows ?? []).filter((r) => phonesMatch(r.phone, digits))
}

/** Move a contact from `previous` BSUID to `next`, only when it holds
 *  `previous` (or none) and no other contact here holds `next`. */
async function moveBsuid(accountId: string, contactId: string, previous: string | null, next: string): Promise<boolean> {
  try {
    const n = await prisma.$executeRaw(Prisma.sql`
      UPDATE contacts
         SET wa_user_id = ${next}
       WHERE id = ${contactId}::uuid
         AND account_id = ${accountId}::uuid
         AND (wa_user_id IS NULL OR wa_user_id = ${previous ?? next})
         AND NOT EXISTS (
           SELECT 1 FROM contacts o
            WHERE o.account_id = ${accountId}::uuid AND o.wa_user_id = ${next} AND o.id <> ${contactId}::uuid)`)
    return Number(n) > 0
  } catch (err) {
    softFail('moveBsuid', err)
    return false
  }
}

export interface SystemChangeMessage {
  from?: string
  from_user_id?: string
  type?: string
  system?: {
    type?: string
    wa_id?: string
    user_id?: string
    previous_user_id?: string
    body?: string
  }
}

export function isBsuidSystemChange(m: unknown): boolean {
  const t = (m as SystemChangeMessage | null | undefined)?.system?.type
  return (m as SystemChangeMessage | null | undefined)?.type === 'system' &&
    (t === 'user_changed_number' || t === 'user_changed_user_id')
}

export interface SystemChangeResult {
  kind: 'user_changed_number' | 'user_changed_user_id' | 'ignored'
  contactId: string | null
  phoneChanged: boolean
  userIdChanged: boolean
  /** Why nothing changed, in words (for the log). */
  reason?: string
}

/** Apply a "user_changed_number" / "user_changed_user_id" system message.
 *  Updates the one matching contact in this workspace; never merges, never
 *  deletes, never takes a number another contact already has. Never throws. */
export async function handleSystemChange(accountId: string, message: SystemChangeMessage): Promise<SystemChangeResult> {
  const none = (kind: SystemChangeResult['kind'], reason: string, contactId: string | null = null): SystemChangeResult =>
    ({ kind, contactId, phoneChanged: false, userIdChanged: false, reason })
  try {
    if (!accountId || !isBsuidSystemChange(message)) return none('ignored', 'not a number or user id change')
    const sys: NonNullable<SystemChangeMessage['system']> = message.system ?? {}
    const nextId = validUserId(sys.user_id)
    const prevId = validUserId(sys.previous_user_id)

    if (sys.type === 'user_changed_user_id') {
      if (!nextId) return none('user_changed_user_id', 'no valid new user id')
      let contactId = prevId ? await contactByBsuid(accountId, prevId) : null
      if (!contactId && sys.wa_id) {
        const byPhone = await contactsWithPhone(accountId, sys.wa_id, true)
        if (byPhone.length === 1) contactId = byPhone[0].id
      }
      if (!contactId) return none('user_changed_user_id', 'no contact holds the previous user id')
      const moved = await moveBsuid(accountId, contactId, prevId, nextId)
      return {
        kind: 'user_changed_user_id', contactId, phoneChanged: false, userIdChanged: moved,
        ...(moved ? {} : { reason: 'contact holds a different user id, or another contact has the new one' }),
      }
    }

    // user_changed_number: messages[].from is the old number, system.wa_id the new.
    const oldPhone = normalizePhone(message.from ?? '')
    const newPhone = normalizePhone(sys.wa_id ?? '')
    if (!newPhone) return none('user_changed_number', 'no new number')

    let contactId: string | null = null
    if (oldPhone) {
      const byOld = await contactsWithPhone(accountId, oldPhone, true)
      const exact = byOld.find((r) => normalizePhone(r.phone) === oldPhone)
      contactId = exact?.id ?? (byOld.length === 1 ? byOld[0].id : null)
    }
    if (!contactId && prevId) contactId = await contactByBsuid(accountId, prevId)
    if (!contactId && nextId) contactId = await contactByBsuid(accountId, nextId)
    if (!contactId) return none('user_changed_number', 'no contact has the old number')

    let phoneChanged = false
    let reason: string | undefined
    if (oldPhone !== newPhone) {
      const taken = (await contactsWithPhone(accountId, newPhone, false)).filter((r) => r.id !== contactId)
      if (taken.length > 0) {
        reason = 'another contact already has the new number; left both as they are'
      } else {
        try {
          const res = await prisma.contact.updateMany({
            where: { id: contactId, account_id: accountId },
            data: { phone: newPhone, phone_normalized: newPhone },
          })
          phoneChanged = (res?.count ?? 0) > 0
        } catch (err) {
          // Unique index on (account, phone_normalized): someone took it meanwhile.
          reason = 'the new number could not be saved'
          console.warn('[bsuid] number change not saved:', err instanceof Error ? err.message : err)
        }
      }
    }
    const userIdChanged = nextId ? await moveBsuid(accountId, contactId, prevId, nextId) : false
    return { kind: 'user_changed_number', contactId, phoneChanged, userIdChanged, ...(reason ? { reason } : {}) }
  } catch (err) {
    console.warn('[bsuid] system change skipped:', err instanceof Error ? err.message : err)
    return none('ignored', 'failed')
  }
}

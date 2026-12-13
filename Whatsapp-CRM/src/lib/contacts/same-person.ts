/**
 * "This may be the same person" — for one contact's screen.
 *
 * An Instagram / Messenger / website customer types their number; it is
 * saved as alternate_phone and identifies nobody (update-field.ts). When
 * that number is another contact's number — usually their WhatsApp
 * contact — staff are told, and can merge the two after checking (for
 * example by phone). Nothing joins on its own.
 *
 * The database does a rough digit match, scoped to this workspace; the
 * exact rules are Find duplicates' own (duplicates.ts), so the hint and
 * that screen never disagree.
 */

import type { PrismaClient } from '@prisma/client'
import { findDuplicateGroups, type DupContact } from './duplicates'
import { isPlaceholderPhone } from './validate'

export interface SamePersonMatch {
  id: string
  name: string | null
  /** A real number only — never a Meta id or a placeholder. */
  phone: string | null
  reasons: string[]
  /** The contact suggested to keep if they are merged. */
  keep: string
}

type Db = Pick<PrismaClient, 'contact' | '$queryRaw'>

function last10(v: string | null | undefined): string | null {
  if (!v || isPlaceholderPhone(v)) return null
  const d = v.replace(/\D/g, '')
  return d.length >= 10 && d.length <= 15 ? d.slice(-10) : null
}

export async function findSamePerson(db: Db, accountId: string, contactId: string): Promise<SamePersonMatch[]> {
  const me = await db.contact.findFirst({
    where: { id: contactId, account_id: accountId },
    select: { id: true, name: true, phone: true, alternate_phone: true, email: true, created_at: true },
  })
  if (!me) return []
  const own = last10(me.phone)
  const alt = last10(me.alternate_phone)
  if (!own && !alt) return []

  // Coarse on purpose: digits only, last ten. findDuplicateGroups below
  // drops anything that is not really the same number.
  const candidates = await db.$queryRaw<DupContact[]>`
    SELECT id::text AS id, name, phone, alternate_phone, email, created_at
    FROM contacts
    WHERE account_id = ${accountId}::uuid
      AND merged_into_contact_id IS NULL
      AND archived_at IS NULL
      AND id <> ${contactId}::uuid
      AND (
        (${alt}::text IS NOT NULL AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${alt}::text)
        OR (${own}::text IS NOT NULL AND right(regexp_replace(coalesce(alternate_phone, ''), '[^0-9]', '', 'g'), 10) = ${own}::text)
        OR (${own}::text IS NOT NULL AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${own}::text)
      )
    LIMIT 20`
  if (candidates.length === 0) return []

  const group = findDuplicateGroups([me, ...candidates]).find((g) => g.contacts.some((c) => c.id === me.id))
  if (!group) return []
  const keep = group.contacts[0].id
  return group.contacts
    .filter((c) => c.id !== me.id)
    .map((c) => ({ id: c.id, name: c.name, phone: last10(c.phone) ? c.phone : null, reasons: group.reasons, keep }))
}

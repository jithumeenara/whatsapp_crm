/**
 * Telegram numbers that receive AI handover alerts (Settings → AI).
 *
 * Owner's rule: handover alerts on Telegram go to the numbers set here —
 * only those. A bot cannot message a phone number directly (Telegram's
 * rule), so each number is linked once:
 *   1. the owner adds a name + number → a one-time start link (48 h);
 *   2. that person opens it and taps Start → the bot asks them to share
 *      their own contact;
 *   3. only if the number Telegram reports matches the number entered is
 *      it verified. A forwarded link opened by someone else fails here.
 * Once any number is verified, Telegram handover alerts go ONLY to the
 * verified numbers (staff-telegram.ts).
 *
 * Plain SQL (migration 207); every query is scoped to the account. The
 * link code is stored hashed.
 */

import crypto from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const START_PREFIX = 'al'
const CODE_TTL_MS = 48 * 60 * 60_000
const MAX_NUMBERS = 10

/** Digits only, 8–15 of them (E.164 range), or null. */
export function cleanAlertPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  return digits.length >= 8 && digits.length <= 15 ? digits : null
}

/** Same number? Telegram reports it with the country code; the owner may
 *  have typed it with or without one — compare the last 10 digits, and
 *  the whole number when both are shorter. */
export function samePhone(entered: string, reported: string): boolean {
  const a = entered.replace(/\D/g, '')
  const b = reported.replace(/\D/g, '')
  if (!a || !b) return false
  // Fewer than 10 digits on either side: only the exact number counts
  // (8–9 trailing digits could belong to a number in another country).
  if (a.length < 10 || b.length < 10) return a === b
  return a.slice(-10) === b.slice(-10)
}

export function hashCode(code: string): string {
  return crypto.createHash('sha256').update(`tg-alert:${code}`).digest('hex')
}

/** A start payload is "al" + 24 url-safe characters (Telegram: ≤ 64, [A-Za-z0-9_-]). */
export function isAlertStartPayload(payload: string | null | undefined): payload is string {
  return typeof payload === 'string' && payload.startsWith(START_PREFIX) && /^al[A-Za-z0-9_-]{24}$/.test(payload)
}

export interface AlertNumberRow {
  id: string
  name: string
  phone: string
  verified: boolean
  pending: boolean
}

export async function listAlertNumbers(accountId: string): Promise<AlertNumberRow[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string; name: string; phone: string; verified_at: Date | null; code_expires_at: Date | null }>>(
      Prisma.sql`SELECT id::text AS id, name, phone, verified_at, code_expires_at FROM telegram_alert_numbers
                 WHERE account_id = ${accountId}::uuid ORDER BY created_at ASC LIMIT ${MAX_NUMBERS}::int`,
    )
    const now = Date.now()
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      verified: !!r.verified_at,
      pending: !r.verified_at && !!r.code_expires_at && r.code_expires_at.getTime() > now,
    }))
  } catch {
    return [] // migration 207 not applied yet
  }
}

/** Adds (or re-links) a number. Returns the start payload to put in the link. */
export async function addAlertNumber(a: { accountId: string; userId: string; name: string; phone: string }): Promise<
  { ok: true; alreadyLinked?: false; id: string; payload: string; expiresAt: Date } | { ok: true; alreadyLinked: true } | { ok: false; error: string }
> {
  const count = await prisma.$queryRaw<Array<{ n: number }>>(
    Prisma.sql`SELECT count(*)::int AS n FROM telegram_alert_numbers WHERE account_id = ${a.accountId}::uuid AND phone <> ${a.phone}`,
  )
  if ((count[0]?.n ?? 0) >= MAX_NUMBERS) return { ok: false, error: `Up to ${MAX_NUMBERS} numbers. Remove one first.` }
  const code = crypto.randomBytes(18).toString('base64url') // 24 characters
  const expiresAt = new Date(Date.now() + CODE_TTL_MS)
  const rows = await prisma.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`INSERT INTO telegram_alert_numbers (account_id, name, phone, code_hash, code_expires_at, created_by)
               VALUES (${a.accountId}::uuid, ${a.name}, ${a.phone}, ${hashCode(code)}, ${expiresAt}, ${a.userId}::uuid)
               ON CONFLICT (account_id, phone) DO UPDATE SET
                 name = EXCLUDED.name, code_hash = EXCLUDED.code_hash, code_expires_at = EXCLUDED.code_expires_at,
                 telegram_user_id = NULL, telegram_chat_id = NULL, verified_at = NULL, updated_at = now()
               WHERE telegram_alert_numbers.verified_at IS NULL
               RETURNING id::text AS id`,
  )
  // No row back: the number is already linked (perhaps a moment ago, after
  // the list loaded). Leave it linked — "New link" must never unlink it.
  const row = rows[0]
  if (!row) return { ok: true, alreadyLinked: true }
  return { ok: true, id: row.id, payload: `${START_PREFIX}${code}`, expiresAt }
}

export async function removeAlertNumber(accountId: string, id: string): Promise<boolean> {
  const n = await prisma.$executeRaw(
    Prisma.sql`DELETE FROM telegram_alert_numbers WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid`,
  )
  return n > 0
}

/** Chat ids of the verified numbers; [] = none set (or table missing). */
export async function verifiedAlertChats(accountId: string): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ chat: string }>>(
      Prisma.sql`SELECT telegram_chat_id AS chat FROM telegram_alert_numbers
                 WHERE account_id = ${accountId}::uuid AND verified_at IS NOT NULL AND telegram_chat_id IS NOT NULL
                 LIMIT ${MAX_NUMBERS}::int`,
    )
    return rows.map((r) => r.chat)
  } catch {
    return []
  }
}

export type EnrolReply = { text: string; askContact?: boolean; removeKeyboard?: boolean }

/**
 * The bot's side of linking. Returns the reply to send, or null when this
 * message has nothing to do with alert numbers (it then goes on to Admin
 * Chat / customer handling as before).
 */
export async function handleAlertEnrolment(a: {
  accountId: string
  fromId: string
  chatId: string
  startPayload: string | null
  contact: { phone: string; ownNumber: boolean } | null
}): Promise<EnrolReply | null> {
  if (isAlertStartPayload(a.startPayload)) {
    const code = a.startPayload.slice(START_PREFIX.length)
    const rows = await prisma.$queryRaw<Array<{ id: string; name: string }>>(
      Prisma.sql`UPDATE telegram_alert_numbers SET telegram_user_id = ${a.fromId}, telegram_chat_id = ${a.chatId}, updated_at = now()
                 WHERE account_id = ${a.accountId}::uuid AND code_hash = ${hashCode(code)} AND code_expires_at > now() AND verified_at IS NULL
                   AND (telegram_user_id IS NULL OR telegram_user_id = ${a.fromId})
                 RETURNING id::text AS id, name`,
    ).catch(() => [] as Array<{ id: string; name: string }>)
    if (rows.length === 0) {
      return { text: 'This link has expired or was already used. Ask your admin for a new one.' }
    }
    return {
      text: `Hi ${rows[0].name}! To get customer alerts here, tap "Share my number" below. It must be the number your admin entered.`,
      askContact: true,
    }
  }
  if (a.contact) {
    const pending = await prisma.$queryRaw<Array<{ id: string; phone: string }>>(
      Prisma.sql`SELECT id::text AS id, phone FROM telegram_alert_numbers
                 WHERE account_id = ${a.accountId}::uuid AND telegram_user_id = ${a.fromId} AND verified_at IS NULL
                   AND code_expires_at > now()
                 ORDER BY updated_at DESC LIMIT 1`,
    ).catch(() => [] as Array<{ id: string; phone: string }>)
    if (pending.length === 0) return null
    if (!a.contact.ownNumber) {
      return { text: 'Please share your own number with the button below, not someone else\'s contact.', askContact: true }
    }
    if (!samePhone(pending[0].phone, a.contact.phone)) {
      return { text: 'This Telegram account\'s number does not match the number your admin entered. Ask them to check it.', removeKeyboard: true }
    }
    // Only the same unverified row for the same Telegram user: "New link"
    // pressed in the gap clears the ids, and must not end up "linked" with
    // no chat to send to.
    const verified = await prisma.$executeRaw(
      Prisma.sql`UPDATE telegram_alert_numbers SET verified_at = now(), code_hash = NULL, code_expires_at = NULL, updated_at = now()
                 WHERE id = ${pending[0].id}::uuid AND account_id = ${a.accountId}::uuid
                   AND verified_at IS NULL AND telegram_user_id = ${a.fromId}`,
    )
    if (verified === 0) {
      return { text: 'This link was changed meanwhile. Ask your admin for a new link.', removeKeyboard: true }
    }
    return { text: '✅ Linked. You will get an alert here whenever a customer needs a person.', removeKeyboard: true }
  }
  return null
}

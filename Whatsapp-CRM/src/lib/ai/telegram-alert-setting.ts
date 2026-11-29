/**
 * "Alert staff on Telegram" — whether a handover also messages the
 * owners/admins linked on Telegram (staff-telegram.ts). On by default:
 * that is how it behaved before the switch existed.
 *
 * Stored in ai_configs.handoff_alert_telegram (migration 180), read with
 * plain SQL rather than through Prisma, so a database without the column
 * keeps loading every config and simply keeps alerts on.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: boolean }>()

export async function telegramAlertsOn(accountId: string): Promise<boolean> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value = true
  try {
    const rows = await prisma.$queryRaw<Array<{ enabled: boolean | null }>>(
      Prisma.sql`SELECT handoff_alert_telegram AS enabled FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = rows[0]?.enabled !== false
  } catch {
    // No column yet: alerts stay on, as before.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

export async function setTelegramAlerts(accountId: string, on: boolean): Promise<void> {
  await prisma.$executeRawUnsafe('ALTER TABLE ai_configs ADD COLUMN IF NOT EXISTS handoff_alert_telegram BOOLEAN NOT NULL DEFAULT true')
  await prisma.$executeRaw(
    Prisma.sql`UPDATE ai_configs SET handoff_alert_telegram = ${on} WHERE account_id = ${accountId}::uuid`,
  )
  cache.delete(accountId)
}

// ── Who gets the handover alert on Telegram ─────────────────────────
//
// Picked in Settings → AI from the team members who linked Telegram
// through Admin Chat (admin_chat_members ids — a link proven by the
// verification code, never a typed chat id). Empty means the default:
// every admin linked with Alerts ticked in Admin Chat.
//
// Stored in ai_configs.handoff_alert_telegram_members (migration 201),
// read with plain SQL so a database without the column keeps working.

const MEMBERS_TTL_MS = 30_000
const membersCache = new Map<string, { at: number; value: string[] }>()

/** Admin Chat member ids chosen for handover alerts; [] = the default. */
export async function telegramAlertMembers(accountId: string): Promise<string[]> {
  const hit = membersCache.get(accountId)
  if (hit && Date.now() - hit.at < MEMBERS_TTL_MS) return hit.value
  let value: string[] = []
  try {
    const rows = await prisma.$queryRaw<Array<{ members: unknown }>>(
      Prisma.sql`SELECT handoff_alert_telegram_members AS members FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    const raw = rows[0]?.members
    value = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
  } catch {
    // No column yet: the default recipients.
  }
  membersCache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns how many config rows were updated (0 = no AI settings saved yet). */
export async function setTelegramAlertMembers(accountId: string, ids: string[]): Promise<number> {
  // The column comes from migration 201 — no DDL at runtime (it needs table
  // ownership and locks ai_configs on every save).
  const updated = await prisma.$executeRaw(
    Prisma.sql`UPDATE ai_configs SET handoff_alert_telegram_members = ${JSON.stringify(ids)}::jsonb WHERE account_id = ${accountId}::uuid`,
  )
  membersCache.delete(accountId)
  return updated
}

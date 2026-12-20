/**
 * Emergency messages in the database (migration 239,
 * ai_configs.emergency_settings). Plain SQL, so a server without the
 * migration reads "off". Cached 30 s per account. Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { detectEmergency, emergencyReason, emergencyReply, parseEmergencySettings, type EmergencySettings } from './emergency'

const TTL_MS = 30_000
const OFF: EmergencySettings = { enabled: false, line: '', message: '' }
const cache = new Map<string, { at: number; value: EmergencySettings }>()

export async function emergencySettingsFor(accountId: string): Promise<EmergencySettings> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value = OFF
  try {
    const rows = await prisma.$queryRaw<Array<{ emergency_settings: unknown }>>(
      Prisma.sql`SELECT emergency_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseEmergencySettings(rows[0]?.emergency_settings)
  } catch {
    // No column yet (migration 239 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 239 not run). */
export async function setEmergencySettings(accountId: string, settings: EmergencySettings): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET emergency_settings = ${JSON.stringify(settings)}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[emergency] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * Both AI paths ask this before the model: null unless the account has it
 * on and the message describes an emergency. Settings are read only when
 * the words match, so ordinary messages cost nothing.
 */
export async function emergencyFor(accountId: string, text: string): Promise<{ reason: string; customerMessage: string } | null> {
  const hit = detectEmergency(text)
  if (!hit) return null
  const settings = await emergencySettingsFor(accountId)
  if (!settings.enabled) return null
  return { reason: emergencyReason(hit.kind), customerMessage: emergencyReply(settings, text) }
}

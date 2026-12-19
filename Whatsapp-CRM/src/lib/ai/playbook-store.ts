/**
 * The account's playbook in the database (ai_configs.playbook_settings,
 * migration 236). Plain SQL, so a server without the migration reads
 * "off". Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { PLAYBOOK_OFF, effectivePlaybook, parsePlaybookSettings, type Playbook, type PlaybookSettings } from './playbook'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: PlaybookSettings }>()

export async function playbookSettingsFor(accountId: string): Promise<PlaybookSettings> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: PlaybookSettings = PLAYBOOK_OFF
  try {
    const rows = await prisma.$queryRaw<Array<{ playbook_settings: unknown }>>(
      Prisma.sql`SELECT playbook_settings FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parsePlaybookSettings(rows[0]?.playbook_settings)
  } catch {
    // No column yet (migration 236 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** The playbook replies follow, or null. */
export async function playbookFor(accountId: string): Promise<Playbook | null> {
  return effectivePlaybook(await playbookSettingsFor(accountId))
}

/** Returns false when the column is missing (migration 236 not run). */
export async function setPlaybookSettings(accountId: string, settings: PlaybookSettings): Promise<boolean> {
  try {
    const clean = parsePlaybookSettings(settings)
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET playbook_settings = ${JSON.stringify(clean)}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[playbook] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

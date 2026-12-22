/**
 * Rebuild phase 2's switch in the database: Off / Practice / On.
 *
 * Kept in ai_configs.style_settings under "understand" (migration 230's
 * JSON column), so no new migration. Plain SQL: a server without the column
 * reads "off". Never throws.
 *
 *  - off:      nothing runs.
 *  - observe:  "Practice" — the message is read and a plan decided beside
 *              the normal reply; the plan is logged, replies do not change.
 *  - act:      "On" — the reply follows the plan (wired in a later step).
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const UNDERSTAND_MODES = ['off', 'observe', 'act'] as const
export type UnderstandMode = (typeof UNDERSTAND_MODES)[number]

export function parseUnderstandSettings(raw: unknown): { mode: UnderstandMode } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return { mode: UNDERSTAND_MODES.find((m) => m === o.mode) ?? 'off' }
}

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: { mode: UnderstandMode } }>()

export async function understandSettingsFor(accountId: string): Promise<{ mode: UnderstandMode }> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: { mode: UnderstandMode } = { mode: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ understand: unknown }>>(
      Prisma.sql`SELECT style_settings -> 'understand' AS understand FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseUnderstandSettings(rows[0]?.understand)
  } catch {
    // No column yet (migration 230 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 230 not run). */
export async function setUnderstandSettings(accountId: string, mode: UnderstandMode): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET style_settings = COALESCE(style_settings, '{}'::jsonb) || jsonb_build_object('understand', ${JSON.stringify({ mode })}::jsonb) WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[turn-plan] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

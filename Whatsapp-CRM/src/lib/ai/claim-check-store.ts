/**
 * "Check what the reply says about the business" (claim-check.ts):
 * Off / Practice / On, per account.
 *
 * Kept in ai_configs.style_settings under "claim_check" (migration 230's
 * JSON column), so no new migration. Plain SQL: a server without the column
 * reads "off". Never throws.
 *
 *  - off:      nothing runs.
 *  - observe:  "Practice" — the reply is checked and what was found is shown
 *              in Inbox → Sources; the reply is not changed.
 *  - act:      "On" — a reply with such sentences is written once more
 *              without them.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const CLAIM_CHECK_MODES = ['off', 'observe', 'act'] as const
export type ClaimCheckMode = (typeof CLAIM_CHECK_MODES)[number]

export function parseClaimCheckSettings(raw: unknown): { mode: ClaimCheckMode } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return { mode: CLAIM_CHECK_MODES.find((m) => m === o.mode) ?? 'off' }
}

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: { mode: ClaimCheckMode } }>()

export async function claimCheckSettingsFor(accountId: string): Promise<{ mode: ClaimCheckMode }> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: { mode: ClaimCheckMode } = { mode: 'off' }
  try {
    const rows = await prisma.$queryRaw<Array<{ claim_check: unknown }>>(
      Prisma.sql`SELECT style_settings -> 'claim_check' AS claim_check FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseClaimCheckSettings(rows[0]?.claim_check)
  } catch {
    // No column yet (migration 230 not run): off.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** Returns false when the column is missing (migration 230 not run). */
export async function setClaimCheckSettings(accountId: string, mode: ClaimCheckMode): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET style_settings = COALESCE(style_settings, '{}'::jsonb) || jsonb_build_object('claim_check', ${JSON.stringify({ mode })}::jsonb) WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[claim-check] settings not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

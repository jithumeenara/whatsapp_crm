/**
 * Hours for customers in the database (ai_configs.customer_hours,
 * migration 238). Plain SQL, so a server without the migration reads
 * "no hours set" and nothing changes. Never throws.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import type { WorkingHours } from '@/lib/agents/working-hours'
import { parseCustomerHours } from './customer-hours'

const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: WorkingHours | null }>()

export async function customerHoursFor(accountId: string): Promise<WorkingHours | null> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let value: WorkingHours | null = null
  try {
    const rows = await prisma.$queryRaw<Array<{ customer_hours: unknown }>>(
      Prisma.sql`SELECT customer_hours FROM ai_configs WHERE account_id = ${accountId}::uuid`,
    )
    value = parseCustomerHours(rows[0]?.customer_hours)
  } catch {
    // No column yet (migration 238 not run): no hours.
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

/** null clears them. Returns false when the column is missing (migration 238 not run). */
export async function setCustomerHours(accountId: string, hours: WorkingHours | null): Promise<boolean> {
  try {
    await prisma.$executeRaw(
      Prisma.sql`UPDATE ai_configs SET customer_hours = ${hours ? JSON.stringify(hours) : null}::jsonb WHERE account_id = ${accountId}::uuid`,
    )
    cache.delete(accountId)
    return true
  } catch (err) {
    console.error('[customer-hours] not saved:', err instanceof Error ? err.message : err)
    return false
  }
}

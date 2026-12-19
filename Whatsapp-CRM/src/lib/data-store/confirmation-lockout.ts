/**
 * A durable limit on guessing the last four digits of one reference.
 * The in-memory limits reset when the server restarts and are per
 * process; this one is a row per (form table, reference) in the database,
 * so a restart or a second server does not hand out fresh tries.
 *
 * A reference is locked after MAX_FAILURES wrong tries inside 24 hours.
 * A right answer does not reset it: otherwise someone who knows one
 * phone's digits could keep the counter low while guessing another's.
 * If the table is missing (migration 224 not yet run) this degrades to
 * "not locked" and the in-memory limits still apply.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const MAX_FAILURES = 10

const missing = (err: unknown) => /form_lookup_failures|does not exist|42P01/i.test(err instanceof Error ? err.message : String(err))

/** Has this reference had too many wrong tries in the last 24 hours? */
export async function isLocked(tableId: string, publicRef: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<Array<{ locked: boolean }>>(Prisma.sql`
      SELECT (failures >= ${MAX_FAILURES}::int AND window_start > now() - interval '24 hours') AS locked
      FROM form_lookup_failures
      WHERE table_id = ${tableId}::uuid AND public_ref = ${publicRef}`)
    return rows[0]?.locked === true
  } catch (err) {
    if (!missing(err)) console.error('[form-lookup] lock check failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/** One more wrong try on an existing reference. Atomic: two at once both count. Returns the count, or null if it could not be stored. */
export async function recordFailure(tableId: string, publicRef: string): Promise<number | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ failures: number }>>(Prisma.sql`
      INSERT INTO form_lookup_failures (table_id, public_ref, failures)
      VALUES (${tableId}::uuid, ${publicRef}, 1)
      ON CONFLICT (table_id, public_ref) DO UPDATE SET
        failures = CASE WHEN form_lookup_failures.window_start < now() - interval '24 hours' THEN 1 ELSE form_lookup_failures.failures + 1 END,
        window_start = CASE WHEN form_lookup_failures.window_start < now() - interval '24 hours' THEN now() ELSE form_lookup_failures.window_start END,
        updated_at = now()
      RETURNING failures`)
    return rows[0]?.failures ?? null
  } catch (err) {
    if (!missing(err)) console.error('[form-lookup] failure count not stored:', err instanceof Error ? err.message : err)
    return null
  }
}

export interface LockedRef {
  publicRef: string
  failures: number
  /** When the 24-hour lock ends (ISO). */
  lockedUntil: string
}

/** References of this table that are locked right now, newest lock first, at most 200. */
export async function listLockedRefs(tableId: string): Promise<LockedRef[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ public_ref: string; failures: number; locked_until: Date }>>(Prisma.sql`
      SELECT public_ref, failures::int AS failures, (window_start + interval '24 hours') AS locked_until
      FROM form_lookup_failures
      WHERE table_id = ${tableId}::uuid
        AND failures >= ${MAX_FAILURES}::int
        AND window_start > now() - interval '24 hours'
      ORDER BY window_start DESC
      LIMIT ${200}::int`)
    return rows.map((r) => ({
      publicRef: r.public_ref,
      failures: Number(r.failures),
      lockedUntil: new Date(r.locked_until).toISOString(),
    }))
  } catch (err) {
    if (!missing(err)) console.error('[form-lookup] listing locks failed:', err instanceof Error ? err.message : err)
    return []
  }
}

/**
 * Lift the lock on one reference. The row only holds the wrong-try count,
 * so removing it is the whole job. Atomic; true if a row was removed.
 * Only a reference that is locked right now is touched: a count still
 * below the limit is left alone, so an unlock never hands out fresh tries.
 */
export async function unlockRef(tableId: string, publicRef: string): Promise<boolean> {
  try {
    const n = await prisma.$executeRaw(Prisma.sql`
      DELETE FROM form_lookup_failures
      WHERE table_id = ${tableId}::uuid AND public_ref = ${publicRef}
        AND failures >= ${MAX_FAILURES}::int
        AND window_start > now() - interval '24 hours'`)
    return n > 0
  } catch (err) {
    if (!missing(err)) console.error('[form-lookup] unlock failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/** Remove rows untouched for 7 days (the lock window is 24 hours, so nothing that still counts is removed). Returns how many went. */
export async function purgeOldLookupFailures(): Promise<number> {
  try {
    return await prisma.$executeRaw(Prisma.sql`DELETE FROM form_lookup_failures WHERE updated_at < now() - interval '7 days'`)
  } catch (err) {
    if (!missing(err)) console.error('[form-lookup] clean-up failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

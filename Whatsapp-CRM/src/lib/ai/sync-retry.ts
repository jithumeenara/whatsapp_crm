/**
 * Trying a knowledge source again after it could not be read.
 *
 * A Google Sheet that was un-shared for an hour, or a website that was
 * down for a night, should come back by itself — but not be hammered
 * forever when the cause is permanent (a deleted sheet, a closed site).
 * So after the first failure an entry is tried again after 10 minutes, then
 * 1 hour, then 6 hours; the fourth failure stops the automatic tries, and
 * the entry stays "failed" with the reason in plain words until somebody
 * presses Re-sync now (which, when it works, clears all of this).
 *
 * The count and the next time live in their own small table
 * (knowledge_sync_retries, migration 220), read and written with plain SQL
 * rather than a Prisma model: a server that has not run the migration yet
 * keeps working exactly as before — every function here swallows a missing
 * table. Pure rules first, database last.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export interface RetryRow {
  attempts: number
  next_retry_at: Date | null
}

const MIN = 60_000
/** The wait after the 1st, 2nd and 3rd failure. A 4th failure stops the tries. */
export const RETRY_BACKOFF_MS: readonly number[] = [10 * MIN, 60 * MIN, 6 * 60 * MIN]

/** Failure number `attemptsSoFar + 1` just happened: what to record. */
export function nextAfterFailure(attemptsSoFar: number, now: Date): { attempts: number; nextRetryAt: Date | null } {
  const attempts = Math.max(0, attemptsSoFar) + 1
  const wait = RETRY_BACKOFF_MS[attempts - 1]
  return { attempts, nextRetryAt: wait === undefined ? null : new Date(now.getTime() + wait) }
}

const WAIT_WORDS = ['10 minutes', '1 hour', '6 hours']

/** What the Training tab shows on the entry: the reason, then what happens next. */
export function failureMessage(reason: string, attempts: number, gaveUp: boolean): string {
  const why = (reason || 'The source could not be read.').trim().slice(0, 300)
  const end = /[.!?]$/.test(why) ? '' : '.'
  if (gaveUp) {
    return `${why}${end} Tried again ${RETRY_BACKOFF_MS.length} times without success, so automatic tries have stopped. Fix the source, then press Re-sync now.`
  }
  return `${why}${end} Trying again automatically in ${WAIT_WORDS[attempts - 1] ?? WAIT_WORDS[WAIT_WORDS.length - 1]} (retry ${attempts} of ${RETRY_BACKOFF_MS.length}).`
}

/** How long a failed entry with no record waits, as before this existed: its kind's normal turn. */
const NORMAL_TURN_MS: Record<string, number> = {
  website: 24 * 60 * MIN,
  sheet: 55 * MIN,
  chatbot: 55 * MIN,
  database: 55 * MIN,
}

/**
 * Should a failed entry be read again now?
 *  - with a record: only when its retry time has come; once the tries are
 *    used up (no time) never, until a re-sync clears it;
 *  - with no record (it failed before this existed, or from a manual
 *    re-sync): at its kind's normal turn, as always.
 */
export function failedItemReady(
  item: { kind: string; last_synced_at?: Date | null },
  row: RetryRow | undefined,
  now: Date,
): boolean {
  if (row) return row.next_retry_at !== null && row.next_retry_at.getTime() <= now.getTime()
  const turn = NORMAL_TURN_MS[item.kind] ?? NORMAL_TURN_MS.sheet
  return !item.last_synced_at || item.last_synced_at.getTime() < now.getTime() - turn
}

export async function loadRetryRows(ids: string[]): Promise<Map<string, RetryRow>> {
  const out = new Map<string, RetryRow>()
  if (ids.length === 0) return out
  try {
    const rows = await prisma.$queryRaw<Array<{ item_id: string; attempts: number; next_retry_at: Date | null }>>(Prisma.sql`
      SELECT item_id, attempts::int AS attempts, next_retry_at
      FROM knowledge_sync_retries
      WHERE item_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
    `)
    for (const r of rows) out.set(r.item_id, { attempts: Number(r.attempts), next_retry_at: r.next_retry_at })
  } catch (err) {
    // The table is missing (migration 220 not run) or the read failed: no records, the old behaviour.
    console.warn('[knowledge-retry] retry records not read:', err instanceof Error ? err.message : err)
  }
  return out
}

/** How long a claimed entry is left alone while its runner fetches it. A runner that dies frees it after this. */
export const CLAIM_LEASE_MS = 15 * MIN

/**
 * Take a failed entry before fetching it, so the hourly sweep and the ten-minute retry
 * cannot both read the same source at once. One conditional update: it moves the retry
 * time ahead only while the record still says what this runner saw (same attempts,
 * time already come), and only one runner gets "1 row changed". An entry with no record
 * is claimed by inserting one. A server without the table claims nothing and fetches, as before.
 */
export async function claimRetry(item: { id: string; account_id: string }, row: RetryRow | undefined, now: Date): Promise<boolean> {
  const lease = new Date(now.getTime() + CLAIM_LEASE_MS)
  try {
    const changed = row
      ? await prisma.$executeRaw(Prisma.sql`
          UPDATE knowledge_sync_retries
          SET next_retry_at = ${lease}::timestamptz, updated_at = now()
          WHERE item_id = ${item.id}::uuid
            AND attempts = ${row.attempts}::int
            AND next_retry_at IS NOT NULL
            AND next_retry_at <= ${now}::timestamptz
        `)
      : await prisma.$executeRaw(Prisma.sql`
          INSERT INTO knowledge_sync_retries (item_id, account_id, attempts, next_retry_at, updated_at)
          VALUES (${item.id}::uuid, ${item.account_id}::uuid, 0::int, ${lease}::timestamptz, now())
          ON CONFLICT (item_id) DO NOTHING
        `)
    return Number(changed) > 0
  } catch (err) {
    console.warn('[knowledge-retry] entry not claimed, fetching anyway:', err instanceof Error ? err.message : err)
    return true
  }
}

export async function saveFailure(item: { id: string; account_id: string }, attempts: number, next: Date | null): Promise<void> {
  try {
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO knowledge_sync_retries (item_id, account_id, attempts, next_retry_at, updated_at)
      VALUES (${item.id}::uuid, ${item.account_id}::uuid, ${attempts}::int, ${next}::timestamptz, now())
      ON CONFLICT (item_id) DO UPDATE
        SET attempts = EXCLUDED.attempts, next_retry_at = EXCLUDED.next_retry_at, updated_at = now()
    `)
  } catch (err) {
    console.warn('[knowledge-retry] retry record not saved:', err instanceof Error ? err.message : err)
  }
}

export async function clearRetry(itemId: string): Promise<void> {
  try {
    await prisma.$executeRaw(Prisma.sql`DELETE FROM knowledge_sync_retries WHERE item_id = ${itemId}::uuid`)
  } catch (err) {
    console.warn('[knowledge-retry] retry record not cleared:', err instanceof Error ? err.message : err)
  }
}

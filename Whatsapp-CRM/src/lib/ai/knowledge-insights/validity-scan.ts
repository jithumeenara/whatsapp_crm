/**
 * Looks through the text of knowledge entries that have no end date and
 * writes down any end date found in it (validity-detect.ts) as a suggestion
 * for the owner to accept or dismiss. Nothing is ever applied here.
 *
 *   scanAccountValidity(accountId)   one account (the "Scan again" button)
 *   runValidityScanDaily()           every account, at most once a day (server.ts)
 *
 * A rerun never duplicates: rows are inserted with ON CONFLICT DO NOTHING on
 * (entry, hash of the text read, date), so a pending, accepted or dismissed
 * date for the same text is left alone, and an entry whose text changed is
 * read afresh. If the table is missing (migration 227 not yet run) this
 * degrades to "nothing found", like the form lockout does.
 */
import { createHash } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { detectValidityDates } from './validity-detect'

/** Entries read per run, and the longest text read from one of them. */
export const SCAN_ITEM_CAP = 500
export const SCAN_TEXT_CAP = 100_000
/** More than this many dates in one entry is a price list or timetable, not an offer. */
export const SUGGESTIONS_PER_ITEM = 5
/** Kinds whose text is stored in the entry itself (sheets and data tables are read live, not here). */
export const SCAN_KINDS = ['qa', 'text', 'document', 'website']


export const isMissingTable = (err: unknown) =>
  /knowledge_validity_suggestions|does not exist|42P01/i.test(err instanceof Error ? err.message : String(err))

export interface ScanResult {
  scanned: number
  created: number
  /** True when migration 227 has not been run on this server yet. */
  unavailable?: boolean
}

interface ItemRow { id: string; kind: string; question: string | null; answer: string | null; content: string | null }

const itemText = (r: ItemRow) => (r.kind === 'qa' ? `${r.question ?? ''}\n${r.answer ?? ''}` : r.content ?? '')

export async function scanAccountValidity(accountId: string, now: Date = new Date()): Promise<ScanResult> {
  try {
    const zone = await businessTimezone(accountId)
    const items = await prisma.$queryRaw<ItemRow[]>(Prisma.sql`
      SELECT id, kind, question, answer, LEFT(content, ${SCAN_TEXT_CAP}::int) AS content
      FROM ai_knowledge_items
      WHERE account_id = ${accountId}::uuid
        AND status <> 'disabled'
        AND effective_until IS NULL
        AND kind IN (${Prisma.join(SCAN_KINDS)})
      ORDER BY updated_at DESC
      LIMIT ${SCAN_ITEM_CAP}::int
    `)
    let created = 0
    let n = 0
    for (const item of items) {
      if (++n % 50 === 0) await new Promise((r) => setImmediate(r))
      const text = itemText(item)
      if (!text.trim()) continue
      const found = detectValidityDates(text, { timeZone: zone, now }).slice(0, SUGGESTIONS_PER_ITEM)
      if (found.length === 0) continue
      const hash = createHash('sha256').update(text).digest('hex')
      for (const f of found) {
        const inserted = await prisma.$executeRaw(Prisma.sql`
          INSERT INTO knowledge_validity_suggestions (account_id, item_id, suggested_until, evidence, content_hash)
          VALUES (${accountId}::uuid, ${item.id}::uuid, ${f.until}, ${f.evidence.slice(0, 300)}, ${hash})
          ON CONFLICT (item_id, content_hash, suggested_until) DO NOTHING
        `)
        created += Number(inserted)
      }
    }
    return { scanned: items.length, created }
  } catch (err) {
    if (isMissingTable(err)) return { scanned: 0, created: 0, unavailable: true }
    throw err
  }
}

let lastDailyRun = 0

/** Every account with entries to read. Runs at most once in 23 hours per process; one failing account never stops the rest. */
export async function runValidityScanDaily(now: Date = new Date()): Promise<number> {
  if (now.getTime() - lastDailyRun < 23 * 3_600_000) return 0
  lastDailyRun = now.getTime()
  const accounts = await prisma.$queryRaw<Array<{ account_id: string }>>(Prisma.sql`
    SELECT DISTINCT account_id FROM ai_knowledge_items
    WHERE status <> 'disabled' AND effective_until IS NULL AND kind IN (${Prisma.join(SCAN_KINDS)})
  `)
  let total = 0
  for (const a of accounts) {
    try {
      const r = await scanAccountValidity(a.account_id, now)
      if (r.unavailable) break
      total += r.created
    } catch (err) {
      console.error('[knowledge-validity] account failed:', err instanceof Error ? err.message : err)
    }
    await new Promise((r) => setImmediate(r))
  }
  return total
}


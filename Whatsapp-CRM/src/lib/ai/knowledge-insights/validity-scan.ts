/**
 * Looks through the text of knowledge entries that have no end date and
 * writes down any end date found in it (validity-detect.ts) as a suggestion
 * for the owner to accept or dismiss. Nothing is ever applied here.
 *
 *   scanAccountValidity(accountId)   one account (the "Scan again" button)
 *   runValidityScanDaily()           every account, at most once a day (server.ts)
 *
 * A rerun never duplicates: a date that already has a row for its entry
 * (pending, accepted or dismissed, whatever the text was when it was read)
 * is skipped, and the insert is ON CONFLICT DO NOTHING as a backstop. The
 * hash of the text is kept for information only. Each run reads up to 500
 * entries that were never read or were edited since (validity_scanned_at),
 * oldest first, so a large knowledge base is covered over several runs.
 * An entry with more than 5 dates is a price list and is skipped. If the
 * table or column is missing (migration 227 not yet run) this degrades to
 * "nothing found", like the form lockout does.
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

export const itemText = (r: Pick<ItemRow, 'kind' | 'question' | 'answer' | 'content'>) => (r.kind === 'qa' ? `${r.question ?? ''}\n${r.answer ?? ''}` : r.content ?? '')

export async function scanAccountValidity(accountId: string, now: Date = new Date()): Promise<ScanResult> {
  try {
    const zone = await businessTimezone(accountId)
    // The moment this scan began: an entry edited while it runs has a later updated_at than the stamp
    // below, so the next run reads it again.
    const startedAt = new Date()
    // Entries never read, or edited since they were read, never-read first and then the longest waiting,
    // so entries past the cap are reached on later runs. validity_scanned_at is written only by the stamp
    // below (plain SQL, no trigger bumps updated_at on ai_knowledge_items), so a stamp never makes an
    // entry look changed.
    const items = await prisma.$queryRaw<ItemRow[]>(Prisma.sql`
      SELECT id, kind, question, answer, LEFT(content, ${SCAN_TEXT_CAP}::int) AS content
      FROM ai_knowledge_items
      WHERE account_id = ${accountId}::uuid
        AND status <> 'disabled'
        AND effective_until IS NULL
        AND kind IN (${Prisma.join(SCAN_KINDS)})
        AND (validity_scanned_at IS NULL
             OR validity_scanned_at < updated_at)
      ORDER BY validity_scanned_at ASC NULLS FIRST, updated_at ASC
      LIMIT ${SCAN_ITEM_CAP}::int
    `)
    if (items.length === 0) return { scanned: 0, created: 0 }

    // Every date that already has a row for its entry (pending, dismissed or accepted, whatever text it was
    // read from) is left alone: an edit or a website re-sync changes the text hash but not the owner's answer.
    const known = new Set<string>()
    const ids = items.map((i) => i.id)
    const seen = await prisma.$queryRaw<Array<{ item_id: string; suggested_until: Date }>>(Prisma.sql`
      SELECT item_id, suggested_until FROM knowledge_validity_suggestions
      WHERE account_id = ${accountId}::uuid AND item_id = ANY(${ids}::uuid[])
    `)
    for (const s of seen) known.add(`${s.item_id}|${new Date(s.suggested_until).getTime()}`)

    let created = 0
    let n = 0
    for (const item of items) {
      if (++n % 50 === 0) await new Promise((r) => setImmediate(r))
      const text = itemText(item)
      if (!text.trim()) continue
      const all = detectValidityDates(text, { timeZone: zone, now })
      // More than a handful of dates is a price list or timetable, not an offer: no guess is better than five.
      if (all.length === 0 || all.length > SUGGESTIONS_PER_ITEM) continue
      const hash = createHash('sha256').update(text).digest('hex')
      for (const f of all) {
        if (known.has(`${item.id}|${f.until.getTime()}`)) continue
        const inserted = await prisma.$executeRaw(Prisma.sql`
          INSERT INTO knowledge_validity_suggestions (account_id, item_id, suggested_until, evidence, content_hash)
          VALUES (${accountId}::uuid, ${item.id}::uuid, ${f.until}, ${f.evidence.slice(0, 300)}, ${hash})
          ON CONFLICT (item_id, content_hash, suggested_until) DO NOTHING
        `)
        created += Number(inserted)
      }
    }
    // Mark exactly the entries read (with or without a date) as scanned.
    await prisma.$executeRaw(Prisma.sql`
      UPDATE ai_knowledge_items
      SET validity_scanned_at = ${startedAt}
      WHERE account_id = ${accountId}::uuid AND id = ANY(${ids}::uuid[])
    `)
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
  // Only a run that got through the accounts uses up the day; a failed query is tried again on the next tick.
  lastDailyRun = now.getTime()
  return total
}


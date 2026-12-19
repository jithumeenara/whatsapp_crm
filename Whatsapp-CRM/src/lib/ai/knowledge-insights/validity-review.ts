/**
 * The owner's review list for end dates found inside knowledge entries
 * (validity-scan.ts writes them; nothing is applied until someone accepts).
 *
 *   listPendingValidity(accountId)                       newest soonest-ending first, at most 200
 *   decideValidity(accountId, userId, id, action)        accept or dismiss one
 *
 * Accept is one transaction: the suggestion is claimed with a conditional
 * update (pending to accepted), then the entry's end date is set only while
 * it is still empty, then the entry's other pending suggestions are closed.
 * If either claim fails nothing is saved, so two people, two tabs or two
 * clicks give one result and a second answer of "already decided".
 * An end date somebody set by hand is never overwritten.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { isMissingTable, itemText, SCAN_TEXT_CAP } from './validity-scan'
import { detectValidityDates } from './validity-detect'

export const LIST_CAP = 200
const CHANGED = 'This entry has changed; scan again'

export class ValidityNotFound extends Error {
  readonly status = 404 as const
  constructor() { super('Not found.'); this.name = 'ValidityNotFound' }
}
export class ValidityConflict extends Error {
  readonly status = 409 as const
  constructor(message: string) { super(message); this.name = 'ValidityConflict' }
}

export interface PendingValidity {
  id: string
  item_id: string
  item_name: string
  evidence: string
  suggested_until: string
  /** The date is already behind us (so accepting it switches the entry off straight away). */
  passed: boolean
}

export async function listPendingValidity(accountId: string, now: Date = new Date()): Promise<PendingValidity[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string; item_id: string; item_name: string; evidence: string; suggested_until: Date }>>(Prisma.sql`
      SELECT s.id, s.item_id, i.name AS item_name, s.evidence, s.suggested_until
      FROM knowledge_validity_suggestions s
      JOIN ai_knowledge_items i ON i.id = s.item_id AND i.account_id = s.account_id
      WHERE s.account_id = ${accountId}::uuid
        AND s.status = 'pending'
        AND i.effective_until IS NULL
        AND i.status <> 'disabled'
      ORDER BY s.suggested_until ASC, s.created_at ASC
      LIMIT ${LIST_CAP}::int
    `)
    return rows.map((r) => ({
      id: r.id,
      item_id: r.item_id,
      item_name: r.item_name,
      evidence: r.evidence,
      suggested_until: new Date(r.suggested_until).toISOString(),
      passed: new Date(r.suggested_until).getTime() < now.getTime(),
    }))
  } catch (err) {
    if (isMissingTable(err)) return []
    throw err
  }
}

export interface Decided {
  item_id: string
  item_name: string
  ai_config_id: string
  until: Date
}

export async function decideValidity(accountId: string, userId: string, id: string, action: 'accept' | 'dismiss'): Promise<Decided> {
  let rows: Array<{ item_id: string; item_name: string; ai_config_id: string; suggested_until: Date }>
  try {
    rows = await prisma.$queryRaw(Prisma.sql`
      SELECT s.item_id, i.name AS item_name, i.ai_config_id, s.suggested_until
      FROM knowledge_validity_suggestions s
      JOIN ai_knowledge_items i ON i.id = s.item_id AND i.account_id = s.account_id
      WHERE s.id = ${id}::uuid AND s.account_id = ${accountId}::uuid
    `)
  } catch (err) {
    if (isMissingTable(err)) throw new ValidityNotFound()
    throw err
  }
  const row = rows[0]
  if (!row) throw new ValidityNotFound()
  const until = new Date(row.suggested_until)
  const decided: Decided = { item_id: row.item_id, item_name: row.item_name, ai_config_id: row.ai_config_id, until }

  if (action === 'dismiss') {
    const n = await prisma.$executeRaw(Prisma.sql`
      UPDATE knowledge_validity_suggestions
      SET status = 'dismissed', decided_by = ${userId}::uuid, decided_at = now()
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'pending'
    `)
    if (Number(n) !== 1) throw new ValidityConflict('Already decided')
    return decided
  }

  const zone = await businessTimezone(accountId)
  const now = new Date()
  try {
    await prisma.$transaction(async (tx) => {
      // The entry may have been edited or switched off since the scan: read it as it is now, and only go on
      // if the text still says this end date.
      const current = await tx.$queryRaw<Array<{ kind: string; question: string | null; answer: string | null; content: string | null; status: string }>>(Prisma.sql`
        SELECT kind, question, answer, LEFT(content, ${SCAN_TEXT_CAP}::int) AS content, status
        FROM ai_knowledge_items
        WHERE id = ${row.item_id}::uuid AND account_id = ${accountId}::uuid
        FOR UPDATE
      `)
      const entry = current[0]
      const stillSays = !!entry && entry.status !== 'disabled' &&
        detectValidityDates(itemText(entry), { timeZone: zone, now }).some((f) => f.until.getTime() === until.getTime())
      if (!stillSays) throw new ValidityConflict(CHANGED)
      const claimed = await tx.$executeRaw(Prisma.sql`
        UPDATE knowledge_validity_suggestions
        SET status = 'accepted', decided_by = ${userId}::uuid, decided_at = now()
        WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'pending'
      `)
      if (Number(claimed) !== 1) throw new ValidityConflict('Already decided')
      const set = await tx.aiKnowledgeItem.updateMany({
        where: { id: row.item_id, account_id: accountId, effective_until: null },
        data: { effective_until: until },
      })
      if (set.count !== 1) throw new ValidityConflict('This entry already has an end date')
      await tx.$executeRaw(Prisma.sql`
        UPDATE knowledge_validity_suggestions
        SET status = 'dismissed', decided_by = ${userId}::uuid, decided_at = now()
        WHERE item_id = ${row.item_id}::uuid AND account_id = ${accountId}::uuid AND status = 'pending' AND id <> ${id}::uuid
      `)
    })
  } catch (err) {
    if (err instanceof ValidityConflict && err.message === 'This entry already has an end date') {
      // Nothing was saved. The entry has its own end date, so its other suggestions can no longer apply either:
      // close them so they do not sit in the list for ever.
      await prisma.$executeRaw(Prisma.sql`
        UPDATE knowledge_validity_suggestions
        SET status = 'dismissed', decided_by = ${userId}::uuid, decided_at = now()
        WHERE item_id = ${row.item_id}::uuid AND account_id = ${accountId}::uuid AND status = 'pending'
      `).catch((e: unknown) => console.error('[knowledge-validity] could not close stale suggestions:', e instanceof Error ? e.message : e))
    }
    if (err instanceof ValidityConflict && err.message === CHANGED) {
      // Nothing was saved. This date no longer matches the entry, so it leaves the list.
      await prisma.$executeRaw(Prisma.sql`
        UPDATE knowledge_validity_suggestions
        SET status = 'dismissed', decided_by = ${userId}::uuid, decided_at = now()
        WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'pending'
      `).catch((e: unknown) => console.error('[knowledge-validity] could not close changed suggestion:', e instanceof Error ? e.message : e))
    }
    throw err
  }
  return decided
}

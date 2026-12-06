/**
 * Earlier contents of a text or Q&A entry (migration 216,
 * knowledge_entry_versions): the last 20 per entry, for "Restore".
 *
 * The browser asks for a snapshot just BEFORE it saves a change; the text
 * snapshotted is read from the database here, never taken from the
 * request, so a snapshot cannot be forged. Restoring is the browser
 * writing a chosen version back through the ordinary PATCH route, after
 * taking a snapshot of what is there now, so a restore can be undone too.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const MAX_VERSIONS = 20
/** Entries whose text belongs to the app. Others are re-read from a source on every sync. */
export const VERSIONED_KINDS = ['qa', 'text', 'document'] as const

export interface VersionRow {
  id: string
  item_id: string
  name: string | null
  question: string | null
  answer: string | null
  content: string | null
  created_at: Date
}

/** Keeps the newest `keep` versions of one entry. Always has a where. */
export async function trimVersions(accountId: string, itemId: string, keep = MAX_VERSIONS): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    DELETE FROM knowledge_entry_versions
    WHERE account_id = ${accountId}::uuid AND item_id = ${itemId}::uuid
      AND id NOT IN (
        SELECT id FROM knowledge_entry_versions
        WHERE account_id = ${accountId}::uuid AND item_id = ${itemId}::uuid
        ORDER BY created_at DESC, id DESC
        LIMIT ${keep}::int
      )
  `)
}

/**
 * Snapshot of what the entry holds right now. Returns the new id, or null
 * when there was nothing to keep (not a versioned kind, or identical to
 * the newest version).
 */
export async function snapshotItemVersion(accountId: string, itemId: string, userId: string | null): Promise<string | null> {
  const item = await prisma.aiKnowledgeItem.findFirst({
    where: { id: itemId, account_id: accountId },
    select: { id: true, kind: true, name: true, question: true, answer: true, content: true },
  })
  if (!item || !(VERSIONED_KINDS as readonly string[]).includes(item.kind)) return null

  const latest = await prisma.$queryRaw<VersionRow[]>(Prisma.sql`
    SELECT id, item_id, name, question, answer, content, created_at
    FROM knowledge_entry_versions
    WHERE account_id = ${accountId}::uuid AND item_id = ${itemId}::uuid
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  `)
  const l = latest[0]
  if (l && l.name === item.name && l.question === item.question && l.answer === item.answer && l.content === item.content) return null

  const rows = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    INSERT INTO knowledge_entry_versions (account_id, item_id, name, question, answer, content, created_by)
    VALUES (${accountId}::uuid, ${itemId}::uuid, ${item.name}, ${item.question}, ${item.answer}, ${item.content}, ${userId}::uuid)
    RETURNING id
  `)
  await trimVersions(accountId, itemId)
  return rows[0]?.id ?? null
}

/** Newest first, without the bodies (they can be 200,000 characters). */
export async function listVersions(accountId: string, itemId: string) {
  return prisma.$queryRaw<Array<{ id: string; created_at: Date; name: string | null; preview: string | null }>>(Prisma.sql`
    SELECT id, created_at, name,
           left(coalesce(nullif(answer, ''), content, ''), 200) AS preview
    FROM knowledge_entry_versions
    WHERE account_id = ${accountId}::uuid AND item_id = ${itemId}::uuid
    ORDER BY created_at DESC, id DESC
    LIMIT ${MAX_VERSIONS}::int
  `)
}

export async function getVersion(accountId: string, itemId: string, versionId: string): Promise<VersionRow | null> {
  const rows = await prisma.$queryRaw<VersionRow[]>(Prisma.sql`
    SELECT id, item_id, name, question, answer, content, created_at
    FROM knowledge_entry_versions
    WHERE id = ${versionId}::uuid AND item_id = ${itemId}::uuid AND account_id = ${accountId}::uuid
  `)
  return rows[0] ?? null
}

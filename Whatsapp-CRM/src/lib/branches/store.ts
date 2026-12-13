/**
 * Branches (migrations 225 and 226). The branch_id columns on leads and
 * whatsapp_config are read and written with raw SQL on purpose: a server
 * that has not run the migrations yet must not break every lead or number
 * query. Every statement carries account_id; a branch id from another
 * business is never accepted.
 */

import { prisma } from '@/lib/db'
import { isUuid } from '@/lib/uuid'
import { effectiveBranchJoin } from './effective'

export const BRANCH_NAME_MAX = 80
export const MAX_BRANCHES = 50

export interface BranchItem { id: string; name: string; is_active: boolean }

export function cleanBranchName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  // A tab or newline is a space; control, zero-width, bidi and invisible-operator characters would
  // make two names look alike or hide text, so they go. NFC makes two spellings of a name one name.
  const n = v
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
  return n.length >= 1 && n.length <= BRANCH_NAME_MAX ? n : null
}

/** The branches table is missing on a server that has not run migration 225. */
function noBranchesTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null
  return e?.code === 'P2021' || e?.meta?.code === '42P01' || /relation "branches" does not exist|table .*branches.* does not exist/i.test(e?.message ?? '')
}
let warned = false

export async function listBranches(accountId: string): Promise<BranchItem[]> {
  try {
    return await prisma.branch.findMany({
      where: { account_id: accountId }, orderBy: [{ created_at: 'asc' }], take: MAX_BRANCHES + 50,
      select: { id: true, name: true, is_active: true },
    })
  } catch (err) {
    if (!noBranchesTable(err)) throw err
    if (!warned) { warned = true; console.error('[branches] the branches table is missing: run migration 225') }
    return []
  }
}

/** A branch of this business that is switched on, else null. */
export async function activeBranch(accountId: string, id: unknown): Promise<BranchItem | null> {
  if (typeof id !== 'string' || !isUuid(id)) return null
  return prisma.branch.findFirst({ where: { id, account_id: accountId, is_active: true }, select: { id: true, name: true, is_active: true } })
}

/** Branch id per WhatsApp number of this business; empty on a server without migration 225. */
export async function numberBranches(accountId: string): Promise<Array<{ id: string; branch_id: string | null }>> {
  try {
    return await prisma.$queryRaw<Array<{ id: string; branch_id: string | null }>>`
      SELECT id::text AS id, branch_id::text AS branch_id FROM whatsapp_config WHERE account_id = ${accountId}::uuid`
  } catch (err) {
    console.error('[branches] could not read number branches:', err instanceof Error ? err.message : err)
    return []
  }
}

/**
 * Gives a number a branch (or none). In the same statement, so together or not at
 * all, the number's leads that have no branch yet are stamped with it: from then
 * on a lead keeps the branch it was stamped with, even if the number moves later.
 * Returns how many numbers changed (0 = not this business's number).
 */
export async function setNumberBranch(accountId: string, numberId: string, branchId: string | null): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ numbers: bigint | number }>>`
    WITH n AS (
      UPDATE whatsapp_config SET branch_id = ${branchId}::uuid
      WHERE id = ${numberId}::uuid AND account_id = ${accountId}::uuid RETURNING id
    ), s AS (
      UPDATE leads SET branch_id = ${branchId}::uuid
      WHERE ${branchId}::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM n)
        AND account_id = ${accountId}::uuid AND whatsapp_config_id = ${numberId}::uuid AND branch_id IS NULL
      RETURNING id
    )
    SELECT (SELECT count(*) FROM n) AS numbers`
  return Number(rows[0]?.numbers ?? 0)
}

/** Where a lead is counted: its own branch, its number's, and the one in force (effectiveBranchJoin). */
export async function leadBranch(accountId: string, leadId: string): Promise<{ own: string | null; fromNumber: string | null; counted: string | null } | null> {
  const rows = await prisma.$queryRaw<Array<{ own: string | null; from_number: string | null; counted: string | null }>>`
    SELECT l.branch_id::text AS own, wc.branch_id::text AS from_number, eb.id::text AS counted
    FROM leads l ${effectiveBranchJoin}
    WHERE l.id = ${leadId}::uuid AND l.account_id = ${accountId}::uuid`
  return rows[0] ? { own: rows[0].own, fromNumber: rows[0].from_number, counted: rows[0].counted } : null
}

/**
 * Sets these leads' branch (this business only). A branch id sets it; null means
 * "use the number's branch": the number's CURRENT active branch, or none when the
 * number has none or the lead has no number. Returns each changed lead with the
 * branch it had before, for the audit log.
 */
export async function setLeadsBranch(accountId: string, leadIds: string[], branchId: string | null): Promise<Array<{ id: string; previous: string | null }>> {
  return prisma.$queryRaw<Array<{ id: string; previous: string | null }>>`
    WITH old AS (
      SELECT id, branch_id FROM leads WHERE account_id = ${accountId}::uuid AND id = ANY(${leadIds}::uuid[]) FOR UPDATE
    )
    UPDATE leads l SET branch_id = CASE WHEN ${branchId}::uuid IS NOT NULL THEN ${branchId}::uuid ELSE (
      SELECT b.id FROM whatsapp_config wc
      JOIN branches b ON b.id = wc.branch_id AND b.account_id = l.account_id AND b.is_active = true
      WHERE wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id) END
    FROM old WHERE l.id = old.id AND l.account_id = ${accountId}::uuid
    RETURNING l.id::text AS id, old.branch_id::text AS previous`
}

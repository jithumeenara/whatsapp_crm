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
    .replace(/[\u0000-\u001f\u007f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}]/gu, '')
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

export interface NumberBranchResult { numbers: number; previous: string | null; stamped: number; ids: string[] }

/**
 * Gives a number a branch (or none). In the same statement, so together or not at
 * all, the number's leads that have no branch yet are stamped, and only with the
 * branch they were already counted under: the number's old branch if it was
 * switched on; nothing (they stay Unassigned) if it was switched off; the new
 * branch only when the number had no branch before. From then on a lead keeps its
 * stamp, even if the number moves. The branch given must be an active branch of
 * this business (checked in the statement). numbers = 0: nothing changed.
 */
export async function setNumberBranch(accountId: string, numberId: string, branchId: string | null): Promise<NumberBranchResult> {
  const rows = await prisma.$queryRaw<Array<{ numbers: bigint | number; previous: string | null; stamped: bigint | number; ids: string[] | null }>>`
    WITH old AS (
      SELECT wc.id, wc.branch_id,
        CASE WHEN wc.branch_id IS NULL THEN ${branchId}::uuid
             ELSE (SELECT b.id FROM branches b WHERE b.id = wc.branch_id AND b.account_id = wc.account_id AND b.is_active = true) END AS stamp
      FROM whatsapp_config wc WHERE wc.id = ${numberId}::uuid AND wc.account_id = ${accountId}::uuid
    ), n AS (
      UPDATE whatsapp_config SET branch_id = ${branchId}::uuid
      WHERE id = ${numberId}::uuid AND account_id = ${accountId}::uuid
        AND (${branchId}::uuid IS NULL OR EXISTS (SELECT 1 FROM branches WHERE id = ${branchId}::uuid AND account_id = ${accountId}::uuid AND is_active = true))
      RETURNING id
    ), s AS (
      UPDATE leads l SET branch_id = old.stamp
      FROM old
      WHERE EXISTS (SELECT 1 FROM n) AND old.stamp IS NOT NULL
        AND l.account_id = ${accountId}::uuid AND l.whatsapp_config_id = old.id AND l.branch_id IS NULL
      RETURNING l.id
    )
    SELECT (SELECT count(*) FROM n) AS numbers,
      (SELECT branch_id::text FROM old) AS previous,
      (SELECT count(*) FROM s) AS stamped,
      (SELECT array_agg(x.id::text) FROM (SELECT id FROM s LIMIT 200) x) AS ids`
  const r = rows[0]
  return { numbers: Number(r?.numbers ?? 0), previous: r?.previous ?? null, stamped: Number(r?.stamped ?? 0), ids: r?.ids ?? [] }
}

/**
 * How many earlier leads giving this number this branch would place in it: only the
 * first branch a number ever gets does that; moving a number never moves a lead.
 */
export async function countEarlierLeads(accountId: string, numberId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: bigint | number }>>`
    SELECT count(*) AS n FROM leads l
    JOIN whatsapp_config wc ON wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id
    WHERE wc.id = ${numberId}::uuid AND wc.account_id = ${accountId}::uuid AND wc.branch_id IS NULL AND l.branch_id IS NULL`
  return Number(rows[0]?.n ?? 0)
}

/** Where a lead is counted: its own branch, its number's, and the one in force (effectiveBranchJoin). */
export async function leadBranch(accountId: string, leadId: string): Promise<{ own: string | null; fromNumber: string | null; counted: string | null; hasNumber: boolean } | null> {
  const rows = await prisma.$queryRaw<Array<{ own: string | null; from_number: string | null; counted: string | null; has_number: boolean }>>`
    SELECT l.branch_id::text AS own, wc.branch_id::text AS from_number, eb.id::text AS counted, (l.whatsapp_config_id IS NOT NULL) AS has_number
    FROM leads l ${effectiveBranchJoin}
    WHERE l.id = ${leadId}::uuid AND l.account_id = ${accountId}::uuid`
  return rows[0] ? { own: rows[0].own, fromNumber: rows[0].from_number, counted: rows[0].counted, hasNumber: rows[0].has_number } : null
}

export interface LeadBranchChange { id: string; previous: string | null; next: string | null; no_number: boolean }

/**
 * Sets these leads' branch (this business only). A branch id sets it, and it must be
 * an active branch of this business (checked in the statement); null means "use the
 * number's branch": the number's CURRENT active branch, or none when the number has
 * none or the lead has no number. Returns only the leads whose branch really changed,
 * each with the branch it had before (for the audit log) and the one it has now.
 */
export async function setLeadsBranch(accountId: string, leadIds: string[], branchId: string | null): Promise<LeadBranchChange[]> {
  return prisma.$queryRaw<LeadBranchChange[]>`
    WITH old AS (
      SELECT l.id, l.branch_id, l.whatsapp_config_id,
        CASE WHEN ${branchId}::uuid IS NOT NULL THEN ${branchId}::uuid ELSE (
          SELECT b.id FROM whatsapp_config wc
          JOIN branches b ON b.id = wc.branch_id AND b.account_id = l.account_id AND b.is_active = true
          WHERE wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id) END AS next_branch
      FROM leads l WHERE l.account_id = ${accountId}::uuid AND l.id = ANY(${leadIds}::uuid[])
    )
    UPDATE leads l SET branch_id = old.next_branch
    FROM old
    WHERE l.id = old.id AND l.account_id = ${accountId}::uuid
      AND old.branch_id IS DISTINCT FROM old.next_branch
      AND (${branchId}::uuid IS NULL OR EXISTS (SELECT 1 FROM branches WHERE id = ${branchId}::uuid AND account_id = ${accountId}::uuid AND is_active = true))
    RETURNING l.id::text AS id, old.branch_id::text AS previous, old.next_branch::text AS next, (old.whatsapp_config_id IS NULL) AS no_number`
}

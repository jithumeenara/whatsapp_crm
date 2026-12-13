/**
 * Branches (migrations 225 and 226). The branch_id columns on leads and
 * whatsapp_config are read and written with raw SQL on purpose: a server
 * that has not run the migrations yet must not break every lead or number
 * query. Every statement carries account_id; a branch id from another
 * business is never accepted.
 */

import { prisma } from '@/lib/db'
import { isUuid } from '@/lib/uuid'

export const BRANCH_NAME_MAX = 80
export const MAX_BRANCHES = 50

export interface BranchItem { id: string; name: string; is_active: boolean }

export function cleanBranchName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  // Control, zero-width and bidi characters would make two names look alike or hide text.
  const n = v.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim()
  return n.length >= 1 && n.length <= BRANCH_NAME_MAX ? n : null
}

export async function listBranches(accountId: string): Promise<BranchItem[]> {
  return prisma.branch.findMany({
    where: { account_id: accountId }, orderBy: [{ created_at: 'asc' }], take: MAX_BRANCHES + 50,
    select: { id: true, name: true, is_active: true },
  })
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

/** Returns how many numbers changed (0 = not this business's number). */
export async function setNumberBranch(accountId: string, numberId: string, branchId: string | null): Promise<number> {
  return prisma.$executeRaw`UPDATE whatsapp_config SET branch_id = ${branchId}::uuid WHERE id = ${numberId}::uuid AND account_id = ${accountId}::uuid`
}

export async function leadBranch(accountId: string, leadId: string): Promise<{ own: string | null; fromNumber: string | null } | null> {
  const rows = await prisma.$queryRaw<Array<{ own: string | null; from_number: string | null }>>`
    SELECT l.branch_id::text AS own, wc.branch_id::text AS from_number
    FROM leads l LEFT JOIN whatsapp_config wc ON wc.id = l.whatsapp_config_id AND wc.account_id = l.account_id
    WHERE l.id = ${leadId}::uuid AND l.account_id = ${accountId}::uuid`
  return rows[0] ? { own: rows[0].own, fromNumber: rows[0].from_number } : null
}

export async function setLeadBranch(accountId: string, leadId: string, branchId: string | null): Promise<number> {
  return prisma.$executeRaw`UPDATE leads SET branch_id = ${branchId}::uuid WHERE id = ${leadId}::uuid AND account_id = ${accountId}::uuid`
}

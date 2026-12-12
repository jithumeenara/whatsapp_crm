/**
 * When a lead closed with no outcome actually closed.
 *
 * Won and lost leads carry converted_at / lost_at. A plain "closed" has
 * neither, and updated_at moves with every later edit — which restarted the
 * returning-enquiry grace period and hid the customer's messages sent before
 * the edit (review finding, 2026-12-07). Every path that changes a lead's
 * status writes a `stage_change` activity, so the newest one is the close.
 */
import type { Prisma, PrismaClient } from '@prisma/client'
import type { LeadForReturning } from './returning'

type Db = Pick<PrismaClient, 'leadActivity'> | Prisma.TransactionClient

export async function attachCloseTimes<T extends LeadForReturning>(db: Db, accountId: string, leads: readonly T[]): Promise<T[]> {
  const ids = leads.filter((l) => l.status === 'closed' && !l.converted_at && !l.lost_at).map((l) => l.id)
  if (ids.length === 0) return [...leads]
  try {
    const rows = await db.leadActivity.groupBy({
      by: ['lead_id'],
      where: { account_id: accountId, lead_id: { in: ids }, type: 'stage_change' },
      _max: { created_at: true },
    })
    const at = new Map(rows.map((r) => [r.lead_id, r._max.created_at]))
    return leads.map((l) => (at.get(l.id) ? { ...l, closed_at: at.get(l.id) } : l))
  } catch (err) {
    // No history read: updated_at stays the fallback, as before.
    console.error('[leads] close times not read:', err instanceof Error ? err.message : err)
    return [...leads]
  }
}

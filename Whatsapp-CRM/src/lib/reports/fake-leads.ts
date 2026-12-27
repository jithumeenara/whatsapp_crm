/**
 * Lead AI step 7b in Reports: how many of this period's leads may be fake,
 * by source and by ad, so the owner sees which ad money brings junk.
 *
 * Counts only, no customer names or numbers. A lead counts as "may be fake"
 * while its flag stands; one a person marked "Not fake" does not count.
 * Scoped like the rest of the lead report: the account, and for a
 * personal report the leads assigned to that person. Never throws: no table
 * yet, or a read failure, gives null and the report carries on.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { cohortSql } from './summary'

export interface FakeRow { label: string; total: number; fake: number }
export interface FakeLeadStats { total: number; fake: number; bySource: FakeRow[]; byAd: FakeRow[] }

type Raw = Array<{ label: string | null; total: number; fake: number }>

export async function fakeLeadStats(a: { accountId: string; userId: string | null; from: Date; to: Date }): Promise<FakeLeadStats | null> {
  try {
    const flags = Prisma.sql`LEFT JOIN lead_fake_flags f ON f.lead_id = l.id AND f.account_id = l.account_id AND f.flagged_at IS NOT NULL`
    const where = Prisma.sql`WHERE ${cohortSql({ accountId: a.accountId, userId: a.userId, db: prisma }, a.from, a.to)}`
    const [totals, bySource, byAd] = await Promise.all([
      prisma.$queryRaw<Raw>(Prisma.sql`
        SELECT NULL AS label, count(*)::int AS total, count(f.lead_id)::int AS fake
          FROM leads l ${flags} ${where}`),
      prisma.$queryRaw<Raw>(Prisma.sql`
        SELECT l.source AS label, count(*)::int AS total, count(f.lead_id)::int AS fake
          FROM leads l ${flags} ${where}
         GROUP BY l.source
         ORDER BY 3 DESC, 2 DESC
         LIMIT 20`),
      prisma.$queryRaw<Raw>(Prisma.sql`
        SELECT coalesce(max(c.ad_name), l.ad_id) AS label, count(*)::int AS total, count(f.lead_id)::int AS fake
          FROM leads l ${flags}
          LEFT JOIN ad_catalog c ON c.account_id = l.account_id AND c.ad_id = l.ad_id
          ${where}
           AND l.ad_id IS NOT NULL
         GROUP BY l.ad_id
        HAVING count(f.lead_id) > 0
         ORDER BY 3 DESC, 2 DESC
         LIMIT 10`),
    ])
    const rows = (r: Raw) => r.map((x) => ({ label: (x.label ?? 'Unknown').slice(0, 120), total: x.total, fake: x.fake }))
    return { total: totals[0]?.total ?? 0, fake: totals[0]?.fake ?? 0, bySource: rows(bySource), byAd: rows(byAd) }
  } catch (err) {
    console.error('[reports] fake lead counts failed:', err instanceof Error ? err.message : err)
    return null
  }
}

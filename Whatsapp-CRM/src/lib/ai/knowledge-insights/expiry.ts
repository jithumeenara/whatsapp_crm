/**
 * Daily notice to the account's owners and admins when a knowledge entry
 * stops being valid within 7 days, so an out-of-date fee list is never
 * the first sign of trouble. Uses the existing push notification (the
 * same one the AI budget notice uses); no new channel.
 *
 * Each (entry, end date) is announced once: the row in
 * knowledge_expiry_notices is claimed with INSERT ... ON CONFLICT DO
 * NOTHING first, so two servers or two runs send one notice. Changing an
 * entry's end date makes it eligible again.
 *
 *   runKnowledgeExpiryNotices()          every account (for the sweep)
 *   noticeExpiringKnowledge(accountId)   one account (for the route)
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export const NOTICE_DAYS = 7

export interface ExpiryNoticeResult { notified: number; entries: string[] }

/** The notice text for a list of entries. Pure. */
export function expiryNoticeText(entries: Array<{ name: string; effective_until: Date }>, now: Date): { title: string; body: string } {
  const days = (d: Date) => Math.max(0, Math.ceil((d.getTime() - now.getTime()) / 86_400_000))
  const first = entries.slice(0, 3).map((e) => `${e.name} (${days(e.effective_until)} day${days(e.effective_until) === 1 ? '' : 's'})`)
  const more = entries.length > 3 ? ` and ${entries.length - 3} more` : ''
  return {
    title: entries.length === 1 ? 'A knowledge entry expires soon' : `${entries.length} knowledge entries expire soon`,
    body: `${first.join(', ')}${more}. After the end date the assistant stops using them. Update or extend them in Settings, AI, Training.`,
  }
}

export async function noticeExpiringKnowledge(accountId: string, now: Date = new Date()): Promise<ExpiryNoticeResult> {
  const end = new Date(now.getTime() + NOTICE_DAYS * 86_400_000)
  const due = await prisma.$queryRaw<Array<{ id: string; name: string; effective_until: Date }>>(Prisma.sql`
    SELECT i.id, i.name, i.effective_until
    FROM ai_knowledge_items i
    WHERE i.account_id = ${accountId}::uuid
      AND i.status <> 'disabled'
      AND i.effective_until IS NOT NULL
      AND i.effective_until >= ${now}
      AND i.effective_until <= ${end}
      AND NOT EXISTS (
        SELECT 1 FROM knowledge_expiry_notices n
        WHERE n.item_id = i.id AND n.effective_until = i.effective_until
      )
    ORDER BY i.effective_until
    LIMIT 50
  `)

  // Claim each one; only the claims that took effect are announced.
  const claimed: typeof due = []
  for (const e of due) {
    const n = await prisma.$executeRaw(Prisma.sql`
      INSERT INTO knowledge_expiry_notices (item_id, effective_until, account_id)
      VALUES (${e.id}::uuid, ${e.effective_until}, ${accountId}::uuid)
      ON CONFLICT DO NOTHING
    `)
    if (Number(n) === 1) claimed.push(e)
  }
  if (claimed.length === 0) return { notified: 0, entries: [] }

  const { sendPushToUser } = await import('@/lib/push')
  const people = await prisma.profile.findMany({
    where: { account_id: accountId, account_role: { in: ['owner', 'admin'] } },
    select: { user_id: true },
  })
  const text = expiryNoticeText(claimed, now)
  await Promise.all(
    people.map((p) =>
      sendPushToUser(p.user_id, { ...text, tag: 'knowledge-expiry', data: { url: '/settings?tab=ai' } }).catch(() => {}),
    ),
  )
  return { notified: people.length, entries: claimed.map((c) => c.name) }
}

/** Every account that has an entry about to expire. One failing account never stops the rest. */
export async function runKnowledgeExpiryNotices(now: Date = new Date()): Promise<number> {
  const end = new Date(now.getTime() + NOTICE_DAYS * 86_400_000)
  const accounts = await prisma.$queryRaw<Array<{ account_id: string }>>(Prisma.sql`
    SELECT DISTINCT account_id FROM ai_knowledge_items
    WHERE status <> 'disabled' AND effective_until IS NOT NULL
      AND effective_until >= ${now} AND effective_until <= ${end}
  `)
  let total = 0
  for (const a of accounts) {
    try {
      total += (await noticeExpiringKnowledge(a.account_id, now)).entries.length
    } catch (err) {
      console.error('[knowledge-expiry] account failed:', err instanceof Error ? err.message : err)
    }
  }
  return total
}

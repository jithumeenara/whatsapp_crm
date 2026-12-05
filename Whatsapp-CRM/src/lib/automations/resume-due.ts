/**
 * Continue automation runs that are waiting ("wait" and "wait for outcome"
 * steps): every due row of automation_pending_executions is claimed
 * (status 'running', a conditional update — two callers never take the
 * same row) and resumed by the engine.
 *
 * Called every minute from server.ts and by GET /api/automations/cron (an
 * outside pinger with AUTOMATION_CRON_SECRET, still supported). Before the
 * server's own sweep existed, a server without that pinger never resumed a
 * waiting run at all.
 *
 * Imports no next/server (server.ts loads it on demand). Never throws.
 */
import { prisma } from '@/lib/db'
import type { AutomationBranchKey } from '@/types'

export const RESUME_BATCH = 50
/** A plain "wait" more than this far past its time is not sent any more:
 *  a follow-up meant for yesterday, months late, is worse than none (and is
 *  outside WhatsApp's 24-hour window). "Wait for outcome" runs are looked at
 *  every few minutes, so their time is always fresh; they are never expired. */
export const STALE_AFTER_MS = 24 * 3600_000
/** One sweep keeps taking batches until nothing is due or this time is up. */
export const SWEEP_BUDGET_MS = 45_000

/** Mark plain waits far past their time as expired (not sent). Returns how many. */
export async function expireStaleWaits(now: Date = new Date()): Promise<number> {
  try {
    const stale = await prisma.automationPendingExecution.findMany({
      where: { status: 'pending', run_at: { lt: new Date(now.getTime() - STALE_AFTER_MS) } },
      select: { id: true, context: true },
      take: 1000,
    })
    const ids = stale
      .filter((r) => !(r.context && typeof r.context === 'object' && 'wait_outcome' in (r.context as Record<string, unknown>)))
      .map((r) => r.id)
    if (ids.length === 0) return 0
    const res = await prisma.automationPendingExecution.updateMany({
      where: { id: { in: ids }, status: 'pending' },
      data: { status: 'expired' },
    })
    if (res.count) console.warn(`[automations] ${res.count} waiting run(s) were more than a day late and were not sent (expired).`)
    return res.count
  } catch (err) {
    console.error('[automations] expiring stale waits failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

export async function resumeDueAutomationRuns(now: Date = new Date()): Promise<number> {
  let processed = 0
  const startedAt = Date.now()
  try {
    await expireStaleWaits(now)
    const { resumePendingExecution } = await import('@/lib/automations/engine')
    type Ctx = Parameters<typeof resumePendingExecution>[0]['context']
    for (;;) {
      const due = await prisma.automationPendingExecution.findMany({
        where: { status: 'pending', run_at: { lte: now } },
        orderBy: { run_at: 'asc' },
        take: RESUME_BATCH,
      })
      if (due.length === 0) break
      let claimedAny = false
      for (const row of due) {
        const claimed = await prisma.automationPendingExecution.updateMany({
          where: { id: row.id, status: 'pending' },
          data: { status: 'running' },
        })
        if (claimed.count === 0) continue
        claimedAny = true
        try {
          await resumePendingExecution({
            id: row.id,
            automation_id: row.automation_id,
            account_id: row.account_id,
            user_id: row.user_id,
            contact_id: row.contact_id ?? null,
            log_id: row.log_id ?? null,
            parent_step_id: row.parent_step_id ?? null,
            branch: (row.branch as AutomationBranchKey | null) ?? null,
            next_step_position: row.next_step_position,
            context: ((row.context ?? {}) as Ctx),
          })
          processed++
        } catch (err) {
          // One broken run must not hold up the others behind it.
          console.error('[automations] resume failed for', row.id, err instanceof Error ? err.message : err)
          // A "wait for outcome" run is decided only by its atomic running → done
          // step, so handing it back to "pending" is safe; left "running" it
          // would never be looked at again and its deadline would never fire.
          const ctx = row.context as Record<string, unknown> | null
          if (ctx && typeof ctx === 'object' && 'wait_outcome' in ctx) {
            await prisma.automationPendingExecution.updateMany({ where: { id: row.id, status: 'running' }, data: { status: 'pending' } }).catch(() => {})
          }
        }
      }
      if (!claimedAny || due.length < RESUME_BATCH || Date.now() - startedAt > SWEEP_BUDGET_MS) break
    }
  } catch (err) {
    console.error('[automations] resume sweep failed:', err instanceof Error ? err.message : err)
  }
  return processed
}

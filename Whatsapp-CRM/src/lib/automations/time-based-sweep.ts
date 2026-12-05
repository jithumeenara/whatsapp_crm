/**
 * Runs "Time-based" automations — called every minute from server.ts.
 *
 * For each active time_based automation: is a scheduled minute (business
 * time zone) due? If so the slot is claimed in automation_time_runs
 * (INSERT ... ON CONFLICT DO NOTHING) before anything runs, so two servers
 * or a restart never run the same slot twice.
 *
 * SAFETY GATE: runAutomationsForTrigger runs every active automation of a
 * trigger type whose triggerMatches is true. Until triggerMatches targets one
 * time_based automation by ctx.vars.time_based_automation_id, a dispatch
 * would run ALL of them — so the sweep does nothing until it does.
 *
 * Kept free of next/server: server.ts loads this file. The engine is loaded
 * on demand.
 */

import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { dueSlot, firesMoreThanHourly, normalizeTimeBasedConfig } from './time-based-config'

/** Most contacts one slot of one automation will run for. */
export const AUDIENCE_CAP = 2000
const BATCH = 10

let gateWarned = false

type Engine = Pick<typeof import('./engine'), 'runAutomationsForTrigger' | 'triggerMatches'>

function targetingWired(engine: Engine): boolean {
  try {
    const fake = { id: 'a', trigger_type: 'time_based', trigger_config: {} } as never
    return !engine.triggerMatches(fake, { vars: { time_based_automation_id: 'b' } })
  } catch {
    return false
  }
}

/** Returns how many slots it ran. Never throws. */
export async function sweepTimeBasedAutomations(now: Date = new Date()): Promise<number> {
  try {
    const engine: Engine = await import('./engine')
    if (!targetingWired(engine)) {
      if (!gateWarned) {
        gateWarned = true
        console.warn('[time-based] off: triggerMatches does not target one automation yet, so nothing runs.')
      }
      return 0
    }

    const automations = await prisma.automation.findMany({
      where: { trigger_type: 'time_based', is_active: true },
      select: { id: true, account_id: true, trigger_config: true },
    })
    let ran = 0
    for (const automation of automations) {
      try {
        const cfg = normalizeTimeBasedConfig(automation.trigger_config)
        if (!cfg) continue
        // Everyone with a tag: at most once an hour, whatever was saved.
        if (cfg.audience.kind === 'tag' && cfg.schedule.kind === 'cron' && firesMoreThanHourly(cfg.schedule)) continue
        const zone = await businessTimezone(automation.account_id)
        const slot = dueSlot(cfg, now, zone)
        if (!slot) continue

        const claimed = await prisma.$queryRaw<{ automation_id: string }[]>`
          INSERT INTO automation_time_runs (automation_id, account_id, slot_at)
          VALUES (${automation.id}::uuid, ${automation.account_id}::uuid, ${slot})
          ON CONFLICT DO NOTHING
          RETURNING automation_id`
        if (claimed.length === 0) continue
        ran++

        const context = { vars: { time_based_automation_id: automation.id } }
        let contacts = 0
        if (cfg.audience.kind === 'none') {
          await engine.runAutomationsForTrigger({
            accountId: automation.account_id,
            triggerType: 'time_based',
            context,
          })
        } else {
          const rows = await prisma.contactTag.findMany({
            where: {
              tag_id: cfg.audience.tag_id,
              tag: { account_id: automation.account_id },
              contact: {
                account_id: automation.account_id,
                merged_into_contact_id: null,
                opt_in_status: { not: 'opted_out' },
              },
            },
            select: { contact_id: true },
            orderBy: { created_at: 'asc' },
            take: AUDIENCE_CAP,
          })
          for (let i = 0; i < rows.length; i += BATCH) {
            const batch = rows.slice(i, i + BATCH)
            await Promise.all(
              batch.map((r) =>
                engine.runAutomationsForTrigger({
                  accountId: automation.account_id,
                  triggerType: 'time_based',
                  contactId: r.contact_id,
                  context,
                }),
              ),
            )
          }
          contacts = rows.length
        }
        await prisma.$executeRaw`
          UPDATE automation_time_runs SET contacts = ${contacts}::int
          WHERE automation_id = ${automation.id}::uuid AND slot_at = ${slot}`
      } catch (err) {
        console.error('[time-based] automation failed:', automation.id, err)
      }
    }
    return ran
  } catch (err) {
    console.error('[time-based] sweep failed:', err)
    return 0
  }
}

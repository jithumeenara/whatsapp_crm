/**
 * The channel adapters (channels.ts), loaded on demand so nothing here
 * pulls the WhatsApp / Telegram code into start-up. null when they cannot
 * be loaded: asks then reach people only through the app.
 */
import type { DecisionAsk, DecisionDelivery, DecisionLevel } from './contract'
import { alertsEnabledFor } from './alerts-gate'
import { peopleFor } from './ask'

export async function loadDelivery(): Promise<DecisionDelivery | null> {
  try {
    const m = await import('./channels')
    return m.delivery
  } catch (err) {
    console.error('[lead-decisions] could not load the channel adapters:', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Sends asks to the owners/admins (or the supervisors, for an escalated ask) on Telegram and
 * WhatsApp. Only when the Lead AI alerts are on. Never throws; returns how many messages went out.
 */
export async function deliverAsks(accountId: string, asks: DecisionAsk[], level: DecisionLevel, opts: { force?: boolean } = {}): Promise<number> {
  try {
    if (asks.length === 0) return 0
    if (!opts.force && !(await alertsEnabledFor(accountId))) return 0
    const people = await peopleFor(accountId, level)
    if (people.length === 0) return 0
    const delivery = await loadDelivery()
    if (!delivery) return 0
    const r = await delivery.deliver({ accountId, asks, recipients: people.map((p) => ({ userId: p.userId, level })) })
    return r.delivered
  } catch (err) {
    console.error('[lead-decisions] delivery failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

/** Replaces the buttons of an ask with "✅ <summary>". Never throws. */
export async function markDecided(accountId: string, decisionId: string, summary: string): Promise<void> {
  try {
    const delivery = await loadDelivery()
    if (delivery) await delivery.markDecided({ accountId, decisionId, summary })
  } catch (err) {
    console.error('[lead-decisions] could not update the ask:', err instanceof Error ? err.message : err)
  }
}

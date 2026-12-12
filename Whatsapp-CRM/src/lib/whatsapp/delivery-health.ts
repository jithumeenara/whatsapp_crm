/**
 * Delivery health per WhatsApp number (multi-number plan, phase 3):
 * of the messages the business sent in the last 24 hours, how many were
 * delivered, read and failed — against the 7 days before. A sudden drop
 * usually means a broken webhook, a block wave or a quality problem, and
 * nobody notices until customers complain. Shown on the number cards;
 * the sweep tells the owner (push) and the admins (Telegram) once a day.
 *
 * Counts only, scoped by account. Never throws.
 */

import { prisma } from '@/lib/db'

export interface DeliveryStats {
  whatsapp_config_id: string
  sent_24h: number
  delivered_24h: number
  read_24h: number
  failed_24h: number
  /** delivered / sent, 0–1; null when too few to judge. */
  delivered_rate_24h: number | null
  delivered_rate_7d: number | null
  read_rate_24h: number | null
  drop: boolean
}

/** Below this many sends in 24 h a rate means little. */
export const MIN_SENT = 20

export function judge(row: { sent_24h: number; delivered_24h: number; read_24h: number; failed_24h: number; sent_7d: number; delivered_7d: number }): Omit<DeliveryStats, 'whatsapp_config_id'> {
  const rate = (a: number, b: number) => (b >= MIN_SENT ? Math.round((a / b) * 1000) / 1000 : null)
  const d24 = rate(row.delivered_24h, row.sent_24h)
  const d7 = rate(row.delivered_7d, row.sent_7d)
  const failedShare = row.sent_24h >= MIN_SENT ? row.failed_24h / row.sent_24h : 0
  const drop = d24 !== null && ((d7 !== null && d24 < d7 - 0.2) || failedShare > 0.15)
  return {
    sent_24h: row.sent_24h, delivered_24h: row.delivered_24h, read_24h: row.read_24h, failed_24h: row.failed_24h,
    delivered_rate_24h: d24, delivered_rate_7d: d7, read_rate_24h: rate(row.read_24h, row.sent_24h), drop,
  }
}

export async function deliveryStats(accountId: string): Promise<DeliveryStats[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string; sent_24h: number; delivered_24h: number; read_24h: number; failed_24h: number; sent_7d: number; delivered_7d: number }>>`
      SELECT c.whatsapp_config_id::text AS id,
        count(*) FILTER (WHERE m.created_at > now() - interval '1 day')::int AS sent_24h,
        count(*) FILTER (WHERE m.created_at > now() - interval '1 day' AND m.status IN ('delivered', 'read'))::int AS delivered_24h,
        count(*) FILTER (WHERE m.created_at > now() - interval '1 day' AND m.status = 'read')::int AS read_24h,
        count(*) FILTER (WHERE m.created_at > now() - interval '1 day' AND m.status = 'failed')::int AS failed_24h,
        count(*) FILTER (WHERE m.created_at <= now() - interval '1 day')::int AS sent_7d,
        count(*) FILTER (WHERE m.created_at <= now() - interval '1 day' AND m.status IN ('delivered', 'read'))::int AS delivered_7d
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ${accountId}::uuid AND c.channel = 'whatsapp' AND c.whatsapp_config_id IS NOT NULL
        AND m.sender_type IN ('agent', 'bot') AND m.message_id IS NOT NULL AND m.deleted_at IS NULL
        AND m.created_at > now() - interval '8 days'
        -- Messages sent from the phone app (coexistence) have no delivery status here.
        AND (m.bot_source IS NULL OR m.bot_source NOT IN ('phone_app', 'phone_app_history'))
      GROUP BY c.whatsapp_config_id`
    return rows.map((r) => ({ whatsapp_config_id: r.id, ...judge(r) }))
  } catch (err) {
    console.warn('[delivery-health] stats skipped:', err instanceof Error ? err.message : err)
    return []
  }
}

const told = new Map<string, number>()

/** Once a day per number: tell the owner and the Telegram admins about a drop. */
export async function sweepDeliveryDrops(now = Date.now()): Promise<number> {
  let alerts = 0
  try {
    const accounts = await prisma.whatsAppConfig.findMany({ where: { status: 'connected' }, select: { account_id: true }, distinct: ['account_id'], take: 500 })
    for (const { account_id } of accounts) {
      const stats = await deliveryStats(account_id)
      for (const s of stats.filter((x) => x.drop)) {
        const last = told.get(s.whatsapp_config_id) ?? 0
        if (now - last < 24 * 3600_000) continue
        told.set(s.whatsapp_config_id, now)
        const cfg = await prisma.whatsAppConfig.findFirst({ where: { id: s.whatsapp_config_id, account_id }, select: { user_id: true, label: true } })
        if (!cfg) continue
        const name = cfg.label || 'A WhatsApp number'
        const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`)
        const text = `${name}: only ${pct(s.delivered_rate_24h)} of messages were delivered in the last 24 hours (usually ${pct(s.delivered_rate_7d)}), ${s.failed_24h} failed. Check Settings → Channels → WhatsApp and the number's quality in Meta.`
        const { sendPushToUser } = await import('@/lib/push')
        void sendPushToUser(cfg.user_id, { title: 'WhatsApp delivery dropped', body: text, tag: `wa-delivery-${s.whatsapp_config_id}`, data: { type: 'whatsapp_account_alert', field: 'delivery' } })
        const { sendTelegramAdminNotice } = await import('@/lib/ai/staff-telegram')
        const { accountWarning, appLink } = await import('@/lib/alerts/staff-alerts')
        // The figures go in fields so they always show, even with a very long number name.
        void sendTelegramAdminNotice(account_id, accountWarning({
          title: 'WhatsApp delivery dropped',
          headline: `${name}: delivery dropped`,
          fields: [
            { label: 'Delivered, last 24 h', value: pct(s.delivered_rate_24h) },
            { label: 'Usually', value: pct(s.delivered_rate_7d) },
            { label: 'Failed, last 24 h', value: String(s.failed_24h) },
          ],
          text: "Check Settings → Channels → WhatsApp and the number's quality in Meta.",
          url: appLink('/settings'),
        }))
        alerts++
      }
    }
  } catch (err) {
    console.error('[delivery-health] sweep failed:', err instanceof Error ? err.message : err)
  }
  return alerts
}

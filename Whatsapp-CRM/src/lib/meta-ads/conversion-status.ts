/**
 * "Are my results reaching Meta?" — a per-channel summary of the send log
 * (conversion_events) for the last 30 days. Counts and plain-words reasons
 * only: no contact ids, no Meta ids, no tokens leave this file.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

export type StatusChannel = 'whatsapp' | 'instagram' | 'messenger' | 'lead_ads' | 'website'
export const STATUS_CHANNELS: StatusChannel[] = ['whatsapp', 'instagram', 'messenger', 'lead_ads', 'website']

export type StatusRow = { channel: string; status: string; reason: string | null; n: number; last_sent: Date | string | null }
export type ReasonLine = { text: string; action: string; count: number }
export type ChannelStatus = {
  channel: StatusChannel
  sent: number
  waiting: number
  skipped: number
  failed: number
  reasons: ReasonLine[]
  lastSentAt: string | null
}
export type ConversionStatus = { windowDays: number; channels: ChannelStatus[]; setup: { whatsappDataset: boolean; leadAdsDataset: boolean; enabled: boolean } }

/** Known send-log messages (src/lib/meta-ads/conversions.ts) in owner words. */
const REASONS: Array<{ match: RegExp; text: string; action: string }> = [
  { match: /results dataset is created|Quick Connect/i, text: 'No results dataset is connected for WhatsApp.', action: 'Connect WhatsApp with Quick Connect in Settings → Channels, so the dataset is created.' },
  { match: /Lead Ads dataset ID/i, text: 'No Lead Ads dataset is connected.', action: 'Connect a dataset in Settings → Ads (Lead Ads dataset ID above).' },
  { match: /Connect Ads first/i, text: 'Ads is not connected.', action: 'Connect Ads in Settings → Ads.' },
  { match: /No Lead Ads lead id/i, text: 'This lead did not come from a Lead Ads form, so Meta cannot match it.', action: 'Nothing to do for this lead.' },
  { match: /No ad click id/i, text: "This chat didn't come from an ad, so Meta can't match it.", action: 'Nothing to do for this chat.' },
  { match: /No Messenger id/i, text: 'This contact has no Messenger id, so Meta cannot match it.', action: 'Nothing to do for this contact.' },
  { match: /Connect Messenger first/i, text: 'Messenger is not connected.', action: 'Connect Messenger in Settings → Channels.' },
  { match: /page_events permission/i, text: 'Meta has not given this app permission to send Messenger results.', action: 'Add the page_events permission to the Messenger configuration, then reconnect Messenger.' },
  { match: /Instagram account linked/i, text: 'Instagram is not linked to a Facebook Page.', action: 'Link the Instagram account to a Facebook Page, then reconnect Instagram.' },
  { match: /connection expired/i, text: 'The Meta connection has expired.', action: 'Reconnect the channel in Settings, then use Retry failed.' },
  { match: /events permission|did not allow/i, text: 'Meta did not allow the results to be sent.', action: 'The Meta app needs the events permission (and Advanced Access for other businesses).' },
  { match: /busy/i, text: 'Meta was busy.', action: 'It is tried again by itself; use Retry failed if it stays.' },
  { match: /refused/i, text: 'Meta refused the result.', action: 'Check the connection for this channel in Settings, then use Retry failed.' },
  { match: /Could not send/i, text: 'The result could not be sent.', action: 'It is tried again by itself.' },
]

export function explainReason(raw: string | null): { text: string; action: string } {
  if (!raw) return { text: 'No reason was recorded.', action: 'Use Retry failed; if it fails again, check the connection in Settings.' }
  const hit = REASONS.find((r) => r.match.test(raw))
  return hit ? { text: hit.text, action: hit.action } : { text: 'The result was not sent.', action: 'Check the connection for this channel in Settings.' }
}

/** Turn grouped rows into the per-channel table. Pure — easy to test. */
export function summarize(rows: StatusRow[]): ChannelStatus[] {
  const out = new Map<StatusChannel, ChannelStatus>(
    STATUS_CHANNELS.map((c) => [c, { channel: c, sent: 0, waiting: 0, skipped: 0, failed: 0, reasons: [], lastSentAt: null }]),
  )
  const reasons = new Map<StatusChannel, Map<string, ReasonLine>>()
  for (const r of rows ?? []) {
    const ch = out.get(r.channel as StatusChannel)
    if (!ch) continue
    const n = Number(r.n) || 0
    if (r.status === 'sent') {
      ch.sent += n
      if (r.last_sent) {
        const iso = new Date(r.last_sent).toISOString()
        if (!ch.lastSentAt || iso > ch.lastSentAt) ch.lastSentAt = iso
      }
    } else if (r.status === 'pending' || r.status === 'sending') ch.waiting += n
    else if (r.status === 'skipped' || r.status === 'failed') {
      if (r.status === 'skipped') ch.skipped += n
      else ch.failed += n
      const { text, action } = explainReason(r.reason)
      const m = reasons.get(ch.channel) ?? new Map<string, ReasonLine>()
      const prev = m.get(text)
      m.set(text, { text, action, count: (prev?.count ?? 0) + n })
      reasons.set(ch.channel, m)
    }
  }
  for (const [c, m] of reasons) out.get(c)!.reasons = [...m.values()].sort((a, b) => b.count - a.count).slice(0, 3)
  return STATUS_CHANNELS.map((c) => out.get(c)!)
}

export async function loadConversionStatus(accountId: string, timezone: string, days = 30): Promise<ConversionStatus> {
  // Window starts at midnight (business zone) `days - 1` days ago.
  const rows = await prisma.$queryRaw<StatusRow[]>(Prisma.sql`
    SELECT CASE WHEN target = 'crm' THEN 'lead_ads' ELSE COALESCE(channel, 'whatsapp') END AS channel,
           status, last_error AS reason, COUNT(*)::int AS n, MAX(sent_at) AS last_sent
      FROM conversion_events
     WHERE account_id = ${accountId}::uuid
       AND created_at >= (date_trunc('day', now() AT TIME ZONE ${timezone}::text) - make_interval(days => ${days - 1}::int)) AT TIME ZONE ${timezone}::text
     GROUP BY 1, 2, 3`)
  const [ads, settings] = await Promise.all([
    prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { dataset_id: true } }),
    prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { crm_dataset_id: true, enabled: true } }),
  ])
  return {
    windowDays: days,
    channels: summarize(rows),
    setup: { whatsappDataset: Boolean(ads?.dataset_id), leadAdsDataset: Boolean(settings?.crm_dataset_id), enabled: settings?.enabled ?? true },
  }
}

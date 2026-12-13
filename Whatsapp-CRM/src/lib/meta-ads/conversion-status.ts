/**
 * "Are my results reaching Meta?" — a per-channel summary of the send log
 * (conversion_events) for the last 30 days. Counts and plain-words reasons
 * only: no contact ids, no Meta ids, no tokens leave this file.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { sqlZone } from '@/lib/dashboard/aggregates'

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
  /** Reasons beyond the 3 shown. */
  reasonsMore: number
  lastSentAt: string | null
}
export type ConversionStatus = {
  windowDays: number
  channels: ChannelStatus[]
  setup: { whatsappDataset: boolean; leadAdsDataset: boolean; messengerConnected: boolean; enabled: boolean }
}

/** Send-log messages (src/lib/meta-ads/conversions.ts) in owner words. `transient`: Meta may accept it on another try. */
const REASONS: Array<{ match: RegExp; text: string; action: string; transient?: boolean }> = [
  { match: /results dataset is created|Quick Connect/i, text: 'No results dataset is connected for WhatsApp.', action: 'Connect WhatsApp with Quick Connect in Settings → Channels, so the dataset is created.' },
  { match: /Lead Ads dataset ID/i, text: 'No Lead Ads dataset is connected.', action: 'Connect a dataset in Settings → Ads (Lead Ads dataset ID).' },
  { match: /Connect Ads first/i, text: 'Ads is not connected.', action: 'Connect Ads in Settings → Ads.' },
  { match: /No Lead Ads lead id/i, text: 'This lead did not come from a Lead Ads form, so Meta cannot match it.', action: 'Nothing to do for this lead.' },
  { match: /No ad click id/i, text: "This chat didn't come from an ad, so Meta can't match it.", action: 'Nothing to do for this chat.' },
  { match: /No Messenger id/i, text: 'This contact has no Messenger id, so Meta cannot match it.', action: 'Nothing to do for this contact.' },
  { match: /Connect Messenger first/i, text: 'Messenger is not connected.', action: 'Connect Messenger in Settings → Channels.' },
  { match: /page_events permission/i, text: 'Meta has not given this app permission to send Messenger results.', action: 'Add the page_events permission to the Messenger configuration, then reconnect Messenger.' },
  { match: /Instagram account linked/i, text: 'Instagram is not linked to a Facebook Page.', action: 'Link the Instagram account to a Facebook Page, then reconnect Instagram.' },
  { match: /connection expired/i, text: 'The Meta connection has expired.', action: 'Reconnect the channel in Settings.' },
  { match: /events permission|did not allow/i, text: 'Meta did not allow the results to be sent.', action: 'The Meta app needs the events permission (and Advanced Access for other businesses).' },
  { match: /busy/i, text: 'Meta was busy.', action: '', transient: true },
  { match: /refused/i, text: 'Meta refused the result.', action: 'Check the connection for this channel in Settings.', transient: true },
  { match: /Could not send/i, text: 'The result could not be sent.', action: '', transient: true },
]

/** What a row's last error means, and what to do, given where the row is now. */
export function explainReason(raw: string | null, status: string, channel: string): { text: string; action: string } {
  const waiting = status === 'pending' || status === 'sending'
  if (!raw) return { text: 'No reason was recorded.', action: 'Use Retry failed; if it fails again, check the connection in Settings.' }
  const hit = REASONS.find((r) => r.match.test(raw))
  if (!hit) return { text: 'The result was not sent.', action: 'Check the connection for this channel in Settings.' }
  if (waiting) return { text: hit.transient ? `${hit.text.replace(/\.$/, '')} — trying again.` : hit.text, action: 'It is tried again by itself.' }
  let { text, action } = hit
  if (channel === 'instagram' && hit.match.source.includes('Quick Connect')) {
    text = 'Instagram sends through the WhatsApp dataset.'
    action = 'Connect it in Settings → Ads.'
  }
  if (status === 'failed') {
    action = hit.transient ? `Gave up after ${MAX_TRIES} tries.${action ? ` ${action}` : ''} Use Retry failed.` : `${action} Then use Retry failed.`
  } else if (status === 'skipped' && /Settings|Connect|Link|Add/.test(action)) {
    action = `${action} Then use Retry to send the skipped ones.`
  }
  return { text, action }
}
const MAX_TRIES = 6

/** Turn grouped rows into the per-channel table. Pure — easy to test. */
export function summarize(rows: StatusRow[]): ChannelStatus[] {
  const out = new Map<StatusChannel, ChannelStatus>(
    STATUS_CHANNELS.map((c) => [c, { channel: c, sent: 0, waiting: 0, skipped: 0, failed: 0, reasons: [], reasonsMore: 0, lastSentAt: null }]),
  )
  const reasons = new Map<StatusChannel, Map<string, ReasonLine>>()
  for (const r of rows ?? []) {
    const ch = out.get(r.channel as StatusChannel)
    if (!ch) continue
    const n = Number(r.n) || 0
    const waiting = r.status === 'pending' || r.status === 'sending'
    if (r.status === 'sent') {
      ch.sent += n
      if (r.last_sent) {
        const iso = new Date(r.last_sent).toISOString()
        if (!ch.lastSentAt || iso > ch.lastSentAt) ch.lastSentAt = iso
      }
    } else if (waiting) ch.waiting += n
    else if (r.status === 'skipped') ch.skipped += n
    else if (r.status === 'failed') ch.failed += n
    if ((waiting && r.reason) || r.status === 'skipped' || r.status === 'failed') {
      const { text, action } = explainReason(r.reason, r.status, ch.channel)
      const m = reasons.get(ch.channel) ?? new Map<string, ReasonLine>()
      const key = `${r.status === 'failed' ? 'f' : r.status === 'skipped' ? 's' : 'w'}|${text}`
      m.set(key, { text, action, count: (m.get(key)?.count ?? 0) + n })
      reasons.set(ch.channel, m)
    }
  }
  for (const [c, m] of reasons) {
    const all = [...m.values()].sort((a, b) => b.count - a.count)
    out.get(c)!.reasons = all.slice(0, 3)
    out.get(c)!.reasonsMore = Math.max(0, all.length - 3)
  }
  return STATUS_CHANNELS.map((c) => out.get(c)!)
}

export async function loadConversionStatus(accountId: string, timezone: string, days = 30): Promise<ConversionStatus> {
  // Window starts at midnight (business zone) `days - 1` days ago. sqlZone
  // copes with zone names this server's Postgres does not know.
  const zone = await sqlZone(timezone)
  const rows = await prisma.$queryRaw<StatusRow[]>(Prisma.sql`
    SELECT CASE WHEN target = 'crm' THEN 'lead_ads' ELSE COALESCE(channel, 'whatsapp') END AS channel,
           status, last_error AS reason, COUNT(*)::int AS n, MAX(sent_at) AS last_sent
      FROM conversion_events
     WHERE account_id = ${accountId}::uuid
       AND created_at >= (date_trunc('day', now() AT TIME ZONE ${zone}) - make_interval(days => ${days - 1}::int)) AT TIME ZONE ${zone}
     GROUP BY 1, 2, 3`)
  const [ads, settings, fb] = await Promise.all([
    prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { dataset_id: true } }),
    prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { crm_dataset_id: true, enabled: true } }),
    messengerConnected(accountId),
  ])
  return {
    windowDays: days,
    channels: summarize(rows),
    setup: { whatsappDataset: Boolean(ads?.dataset_id), leadAdsDataset: Boolean(settings?.crm_dataset_id), messengerConnected: fb, enabled: settings?.enabled ?? true },
  }
}

async function messengerConnected(accountId: string): Promise<boolean> {
  const r = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM facebook_config WHERE account_id = ${accountId}::uuid AND status = 'connected' LIMIT 1`.catch(() => [])
  return r.length > 0
}

/**
 * The owner's Retry also sends skipped results whose cause is now fixed:
 * the dataset or connection they were waiting for exists, and sending is on.
 * Account-scoped; a row already moved back to waiting is not touched twice.
 * Rows that can never match (not from an ad, no Messenger id) stay skipped.
 */
export async function requeueSkipped(accountId: string): Promise<number> {
  const [ads, settings, fb, ig] = await Promise.all([
    prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { dataset_id: true, access_token: true } }),
    prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { crm_dataset_id: true, enabled: true } }),
    messengerConnected(accountId),
    prisma.$queryRaw<{ page_id: string | null }[]>`SELECT page_id FROM instagram_config WHERE account_id = ${accountId}::uuid LIMIT 1`.catch(() => []),
  ])
  if (settings && !settings.enabled) return 0
  const fixed: string[] = []
  if (ads?.dataset_id) fixed.push('results dataset is created')
  if (settings?.crm_dataset_id && ads?.access_token) fixed.push('Lead Ads dataset ID')
  if (ads?.access_token) fixed.push('Connect Ads first')
  if (fb) fixed.push('Connect Messenger first')
  if (ig[0]?.page_id) fixed.push('Instagram account linked')
  if (fixed.length === 0) return 0
  const now = new Date()
  const r = await prisma.conversionEvent.updateMany({
    where: {
      account_id: accountId,
      status: 'skipped',
      created_at: { gte: new Date(now.getTime() - 30 * 86_400_000) },
      OR: fixed.map((f) => ({ last_error: { contains: f } })),
    },
    data: { status: 'pending', attempts: 0, next_attempt_at: now, updated_at: now },
  })
  return r.count
}

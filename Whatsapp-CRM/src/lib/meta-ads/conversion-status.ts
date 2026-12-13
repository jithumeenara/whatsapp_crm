/**
 * "Are my results reaching Meta?" — a per-channel summary of the send log
 * (conversion_events) for the last 30 days. Counts and plain-words reasons
 * only: no contact ids, no Meta ids, no tokens leave this file.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { sqlZone } from '@/lib/dashboard/aggregates'
import { ERR, PERMANENT_SKIPS, SKIP, tooOldCutoff } from './conversion-messages'

export type StatusChannel = 'whatsapp' | 'instagram' | 'messenger' | 'lead_ads' | 'website'
export const STATUS_CHANNELS: StatusChannel[] = ['whatsapp', 'instagram', 'messenger', 'lead_ads', 'website']

export type StatusRow = { channel: string; status: string; reason: string | null; n: number; last_sent: Date | string | null; old?: boolean }
export type ReasonLine = { text: string; action: string; count: number; tooOld?: boolean }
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

/** Send-log messages (conversion-messages.ts) in owner words. `transient`: Meta may accept it on another try. */
const REASONS: Array<{ codes: string[]; text: string; action: string; transient?: boolean }> = [
  { codes: [SKIP.noWhatsappDataset], text: 'No results dataset is connected for WhatsApp.', action: 'Connect WhatsApp with Quick Connect in Settings → Channels, so the dataset is created.' },
  { codes: [SKIP.noLeadAdsDataset], text: 'No Lead Ads dataset is connected.', action: 'Connect a dataset in Settings → Ads (Lead Ads dataset ID).' },
  { codes: [SKIP.noAds], text: 'Ads is not connected.', action: 'Connect Ads in Settings → Ads.' },
  { codes: [SKIP.noLeadId], text: 'This lead did not come from a Lead Ads form, so Meta cannot match it.', action: 'Nothing to do for this lead.' },
  { codes: [SKIP.noClickId], text: "This chat didn't come from an ad, so Meta can't match it.", action: 'Nothing to do for this chat.' },
  { codes: [SKIP.noMessengerId], text: 'This contact has no Messenger id, so Meta cannot match it.', action: 'Nothing to do for this contact.' },
  { codes: [SKIP.noMessenger], text: 'Messenger is not connected.', action: 'Connect Messenger in Settings → Channels.' },
  { codes: [ERR.noPageEvents], text: 'Meta has not given this app permission to send Messenger results.', action: 'Add the page_events permission to the Messenger configuration, then reconnect Messenger.' },
  { codes: [SKIP.noInstagramPage], text: 'Instagram is not linked to a Facebook Page.', action: 'Link the Instagram account to a Facebook Page, then reconnect Instagram.' },
  { codes: [SKIP.switchedOff], text: 'Sending to Meta was switched off.', action: 'Switch it on above.' },
  { codes: [SKIP.tooOld], text: SKIP.tooOld, action: 'This result cannot be sent any more: Meta only accepts results from the last 7 days. New results will go.' },
  { codes: [ERR.expired], text: 'The Meta connection has expired.', action: 'Reconnect the channel in Settings.' },
  { codes: [ERR.notAllowed], text: 'Meta did not allow the results to be sent.', action: 'The Meta app needs the events permission (and Advanced Access for other businesses).' },
  { codes: [ERR.busy], text: 'Meta was busy.', action: '', transient: true },
  { codes: [ERR.refused, ERR.waRefused], text: 'Meta refused the result.', action: 'Check the connection for this channel in Settings.', transient: true },
  { codes: [ERR.crashed], text: 'The result could not be sent.', action: '', transient: true },
]

/** What a row's last error means, and what to do, given where the row is now. */
export function explainReason(raw: string | null, status: string, channel: string, sendingOn = true): { text: string; action: string } {
  const waiting = status === 'pending' || status === 'sending'
  if (!raw) return { text: 'No reason was recorded.', action: 'Use Retry failed; if it fails again, check the connection in Settings.' }
  const hit = REASONS.find((r) => r.codes.includes(raw))
  if (!hit) return { text: 'The result was not sent.', action: 'Check the connection for this channel in Settings.' }
  if (waiting) return { text: hit.transient ? `${hit.text.replace(/\.$/, '')} — trying again.` : hit.text, action: 'It is tried again by itself.' }
  let { text, action } = hit
  if (channel === 'instagram' && hit.codes.includes(SKIP.noWhatsappDataset)) {
    text = 'Instagram sends through the WhatsApp dataset.'
    action = 'Connect it in Settings → Ads.'
  }
  if (hit.codes[0] === SKIP.switchedOff) {
    action = sendingOn ? 'Make sure sending is on, then use Retry.' : 'Switch it on above, then use Retry.'
  } else if (status === 'failed') {
    action = hit.transient ? `Gave up after ${MAX_TRIES} tries.${action ? ` ${action}` : ''} Use Retry failed.` : `${action} Then use Retry failed.`
  } else if (status === 'skipped' && hit.codes[0] !== SKIP.tooOld && /Settings|Connect|Link|Add|Switch/.test(action)) {
    action = `${action} Then use Retry to send the skipped ones.`
  }
  return { text, action }
}
const MAX_TRIES = 6

/** Turn grouped rows into the per-channel table. Pure — easy to test. */
export function summarize(rows: StatusRow[], sendingOn = true): ChannelStatus[] {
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
      // Meta refuses anything older than 7 days, so the old cause no longer matters
      // (a result that can never match, like 'not from an ad', keeps its own reason).
      const tooOld = Boolean(r.old) && !waiting && !(r.reason && PERMANENT_SKIPS.includes(r.reason))
      const real = explainReason(r.reason, r.status, ch.channel, sendingOn)
      const old = explainReason(SKIP.tooOld, 'skipped', ch.channel, sendingOn)
      // An old result keeps its real cause in view, after the too-old line.
      const text = tooOld && r.reason !== SKIP.tooOld ? `${old.text} Last error: ${real.text}` : tooOld ? old.text : real.text
      const action = tooOld ? old.action : real.action
      const m = reasons.get(ch.channel) ?? new Map<string, ReasonLine>()
      const key = tooOld ? `old|${r.status}|${text}` : `${r.status === 'failed' ? 'f' : r.status === 'skipped' ? 's' : 'w'}|${text}`
      m.set(key, { text, action, tooOld, count: (m.get(key)?.count ?? 0) + n })
      reasons.set(ch.channel, m)
    }
  }
  for (const [c, m] of reasons) {
    const all = [...m.values()].sort((a, b) => Number(Boolean(a.tooOld)) - Number(Boolean(b.tooOld)) || b.count - a.count)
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
           status, last_error AS reason, (created_at < ${tooOldCutoff()}::timestamptz) AS old, COUNT(*)::int AS n, MAX(sent_at) AS last_sent
      FROM conversion_events
     WHERE account_id = ${accountId}::uuid
       AND created_at >= (date_trunc('day', now() AT TIME ZONE ${zone}) - make_interval(days => ${days - 1}::int)) AT TIME ZONE ${zone}
     GROUP BY 1, 2, 3, 4`)
  const [ads, settings, fb] = await Promise.all([
    prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { dataset_id: true } }),
    prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { crm_dataset_id: true, enabled: true } }),
    messengerConnected(accountId),
  ])
  return {
    windowDays: days,
    channels: summarize(rows, settings?.enabled ?? true),
    setup: { whatsappDataset: Boolean(ads?.dataset_id), leadAdsDataset: Boolean(settings?.crm_dataset_id), messengerConnected: fb, enabled: settings?.enabled ?? true },
  }
}

async function messengerConnected(accountId: string): Promise<boolean> {
  const r = await prisma.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM facebook_config WHERE account_id = ${accountId}::uuid AND status = 'connected' LIMIT 1`.catch((err: unknown) => { console.error('[conversions] Messenger connection lookup failed:', err instanceof Error ? err.message : err); return [] })
  return r.length > 0
}

/** Skip messages whose cause is now fixed (so sending them again can work). Empty while sending is off. */
async function fixedSkips(accountId: string): Promise<string[]> {
  const [ads, settings, fb, ig] = await Promise.all([
    prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { dataset_id: true, access_token: true } }),
    prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { crm_dataset_id: true, enabled: true } }),
    messengerConnected(accountId),
    prisma.$queryRaw<{ page_id: string | null }[]>`SELECT page_id FROM instagram_config WHERE account_id = ${accountId}::uuid LIMIT 1`.catch((err: unknown) => { console.error('[conversions] Instagram lookup failed:', err instanceof Error ? err.message : err); return [] as { page_id: string | null }[] }),
  ])
  if (settings && !settings.enabled) return []
  const fixed: string[] = [SKIP.switchedOff]
  if (ads?.dataset_id) fixed.push(SKIP.noWhatsappDataset)
  if (settings?.crm_dataset_id && ads?.access_token) fixed.push(SKIP.noLeadAdsDataset)
  if (ads?.access_token) fixed.push(SKIP.noAds)
  if (fb) fixed.push(SKIP.noMessenger)
  if (ig[0]?.page_id) fixed.push(SKIP.noInstagramPage)
  return fixed
}


/** What the Retry button can really send: failed and fixable-skipped results from the last 7 days. */
export async function retryableCounts(accountId: string): Promise<{ failed: number; skipped: number }> {
  const settings = await prisma.conversionSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
  if (settings && !settings.enabled) return { failed: 0, skipped: 0 }
  const fixed = await fixedSkips(accountId)
  const [failed, skipped] = await Promise.all([
    prisma.conversionEvent.count({ where: { account_id: accountId, status: 'failed', created_at: { gte: tooOldCutoff() } } }),
    fixed.length ? prisma.conversionEvent.count({ where: { account_id: accountId, status: 'skipped', created_at: { gte: tooOldCutoff() }, last_error: { in: fixed } } }) : Promise.resolve(0),
  ])
  return { failed, skipped }
}

/**
 * The owner's Retry also sends skipped results whose cause is now fixed,
 * from the last 7 days (Meta refuses older ones). Account-scoped; a row
 * already moved back to waiting is not touched twice.
 */
export async function requeueSkipped(accountId: string): Promise<number> {
  const fixed = await fixedSkips(accountId)
  if (fixed.length === 0) return 0
  const now = new Date()
  const r = await prisma.conversionEvent.updateMany({
    where: { account_id: accountId, status: 'skipped', created_at: { gte: tooOldCutoff() }, last_error: { in: fixed } },
    data: { status: 'pending', attempts: 0, next_attempt_at: now, updated_at: now },
  })
  return r.count
}

/** Failed results too old to resend (the card says so, so a missing Retry button is explained). */
export async function oldFailedCount(accountId: string): Promise<number> {
  return prisma.conversionEvent.count({ where: { account_id: accountId, status: 'failed', created_at: { lt: tooOldCutoff() } } })
}

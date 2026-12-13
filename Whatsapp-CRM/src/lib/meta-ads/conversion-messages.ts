/**
 * The plain-words messages stored in conversion_events.last_error. Shared by
 * the sender (conversions.ts), the status summary and the "send skipped ones
 * again" allow-list, so a reworded message can never silently break either.
 * Free of imports (safe in the minute job and in tests).
 */

/** Rows are skipped (never sent) for these reasons. */
export const SKIP = {
  noWhatsappDataset: 'Connect WhatsApp with Quick Connect so the results dataset is created.',
  noLeadAdsDataset: 'Add the Lead Ads dataset ID in Settings → Ads to send Lead Ads stages.',
  noAds: 'Connect Ads first.',
  noLeadId: 'No Lead Ads lead id.',
  noClickId: 'No ad click id for this chat.',
  noMessengerId: 'No Messenger id for this contact.',
  noMessenger: 'Connect Messenger first.',
  noInstagramPage: 'Instagram results need the Instagram account linked to a Facebook Page.',
  switchedOff: 'Sending is switched off.',
  tooOld: 'Too old for Meta (more than 7 days).',
} as const

/** Rows fail (or wait to be tried again) with these. */
export const ERR = {
  expired: 'The connection expired — reconnect it in Settings.',
  notAllowed: 'Meta did not allow it — the app needs the events permission (and Advanced Access for other businesses).',
  busy: 'Meta was busy — will try again.',
  refused: 'Meta refused the event — check the connection in Settings.',
  waRefused: 'Meta refused the event — check the WhatsApp connection in Settings.',
  noPageEvents: 'Messenger results need the page_events permission — add it to the Messenger configuration and reconnect.',
  crashed: 'Could not send — will try again.',
} as const

/** Meta refuses an event_time more than 7 days old (whole request fails). */
export const MAX_EVENT_AGE_MS = 7 * 86_400_000

/** Skips that can never be fixed by connecting something: a different chat/lead/contact. */
export const PERMANENT_SKIPS: string[] = [SKIP.noLeadId, SKIP.noClickId, SKIP.noMessengerId]

/**
 * The one "too old" line, everywhere (sender, status summary, Retry): a
 * result older than this is never sent, and never counted as retryable. A
 * minute inside Meta's 7 days, so a send in flight cannot cross the limit.
 */
export const TOO_OLD_MS = MAX_EVENT_AGE_MS - 60_000
export function tooOldCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - TOO_OLD_MS)
}

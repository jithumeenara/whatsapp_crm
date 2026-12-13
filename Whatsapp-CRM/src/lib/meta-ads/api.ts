/**
 * Meta Ads helpers — Conversions API for Business Messaging, plus the
 * Marketing API calls needed for Lead Ads sync, Custom Audiences, and
 * the Ads Insights dashboard. Named-parameter functions throughout, same
 * convention as `@/lib/whatsapp/meta-api.ts` (positional args caused
 * real swapped-argument bugs there before that switch).
 *
 * Verified against Meta's own developer documentation this session:
 *   - Conversions API for Business Messaging onboarding guide
 *   - Lead Ads retrieval + webhooks integration guide
 *   - Ads Insights API reference
 *   - Custom Audiences hashing convention (SHA-256 over normalized values)
 */
import { MARKETING_API_VERSION } from '@/lib/meta/versions'
import { createHash } from 'node:crypto'
import { sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'

// Marketing API v21.0 is retired; one shared version (src/lib/meta/versions.ts).
const META_API_VERSION = MARKETING_API_VERSION
const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

interface MetaErrorResponse {
  error?: {
    message?: string
    code?: number
    error_subcode?: number
    error_user_msg?: string
  }
}

async function throwMetaError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  try {
    const data = (await response.json()) as MetaErrorResponse
    const e = data.error
    if (e) {
      const detail = e.error_user_msg || e.message || fallback
      const code = e.code ? ` (code ${e.code}${e.error_subcode ? `.${e.error_subcode}` : ''})` : ''
      message = `${detail}${code}`
    }
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new Error(message)
}

// ============================================================
// Dataset (Conversions API for Business Messaging)
// ============================================================

/**
 * Creates (or retrieves, if one already exists) the Conversions API
 * dataset for a WhatsApp Business Account — the container every event
 * sent via `sendBusinessMessagingEvent` is posted into. Meta documents
 * one dataset per Page/WABA, so this is safe to call every time a
 * connection is (re)saved — POST is idempotent server-side per Meta's
 * own docs; a GET fallback covers the case where it isn't.
 */
export async function createOrGetDataset(args: {
  wabaId: string
  accessToken: string
}): Promise<{ datasetId: string }> {
  const { wabaId, accessToken } = args
  const createRes = await fetch(`${META_API_BASE}/${wabaId}/dataset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (createRes.ok) {
    const data = (await createRes.json()) as { id?: string; dataset_id?: string }
    const id = data.id ?? data.dataset_id
    if (id) return { datasetId: id }
  }
  // Fall back to reading back whatever dataset already exists for this WABA.
  const getRes = await fetch(`${META_API_BASE}/${wabaId}/dataset`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!getRes.ok) {
    await throwMetaError(getRes, 'Could not create or retrieve a Conversions API dataset for this WhatsApp Business Account')
  }
  const data = (await getRes.json()) as { data?: { id: string }[]; id?: string }
  const id = data.id ?? data.data?.[0]?.id
  if (!id) throw new Error('Meta did not return a dataset ID')
  return { datasetId: id }
}

// ============================================================
// Conversions API for Business Messaging
// ============================================================

export type BusinessMessagingEventName =
  | 'QualifiedLead' | 'Purchase' | 'LeadSubmitted' | 'InitiateCheckout'
  | 'Schedule' | 'Contact'

export interface SendBusinessMessagingEventArgs {
  datasetId: string
  accessToken: string
  eventName: BusinessMessagingEventName
  /** Unix seconds. */
  eventTime: number
  /** Which surface this outcome happened on — changes both
   *  `messaging_channel` and which id key `user_data` needs, per Meta's
   *  Conversions API for Business Messaging docs. Defaults to 'whatsapp'
   *  so every pre-existing call site keeps working unchanged. */
  channel?: 'whatsapp' | 'instagram'
  /** Required when channel is 'whatsapp' (or omitted). */
  wabaId?: string
  /** Required when channel is 'instagram' — the Facebook Page ID linked
   *  to the Instagram account (Meta attributes Instagram messaging events
   *  by Page, not by a WABA-equivalent id). */
  pageId?: string
  /** The click ID captured from the inbound webhook's referral object —
   *  the whole point of this call: tying a real outcome back to the ad
   *  that started the conversation. */
  ctwaClid?: string | null
  customData?: { currency?: string; value?: number }
  /** Stable id for this outcome (same record, same kind → same id), so a
   *  repeat report — a double press, a retry, reopened and closed again —
   *  is counted once by Meta instead of twice. */
  eventId?: string
}

/**
 * Reports one real outcome (a lead qualifying, a deal closing) back to
 * Meta for a WhatsApp or Instagram conversation. Silently a no-op from the
 * caller's side if there's no ctwa_clid — Meta has nothing to attribute the
 * event to without it, so sending anyway would just be a wasted call; call
 * sites check for a stored ctwa_clid before calling this at all.
 */
export async function sendBusinessMessagingEvent(args: SendBusinessMessagingEventArgs): Promise<void> {
  const { datasetId, accessToken, eventName, eventTime, wabaId, pageId, ctwaClid, customData, eventId } = args
  const channel = args.channel ?? 'whatsapp'
  const res = await fetch(`${META_API_BASE}/${datasetId}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      data: [{
        event_name: eventName,
        event_time: eventTime,
        ...(eventId ? { event_id: eventId } : {}),
        action_source: 'business_messaging',
        messaging_channel: channel,
        user_data: {
          ...(channel === 'instagram' ? { page_id: pageId } : { whatsapp_business_account_id: wabaId }),
          ...(ctwaClid ? { ctwa_clid: ctwaClid } : {}),
        },
        ...(customData ? { custom_data: customData } : {}),
      }],
    }),
    // A stuck connection must not hold the minute job: a timeout throws and counts as a failed attempt.
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) {
    await throwMetaError(res, `Failed to send ${eventName} to Meta Conversions API`)
  }
}

// ============================================================
// Standard Web Conversions API (a client's own website, not WhatsApp)
// ============================================================
//
// Distinct from sendBusinessMessagingEvent above: this pairs with a
// normal Meta Pixel on a website, uses action_source: "website", and
// posts to the PIXEL's own events edge rather than a messaging dataset.
// Real per-event dedup with the Pixel requires the same event_name +
// event_id to appear in both — the caller (the /api/meta-ads/track relay
// route, and the snippet it's paired with) is responsible for generating
// one event_id and using it in both places.

export interface WebConversionUserData {
  email?: string
  phone?: string
  clientIpAddress?: string
  clientUserAgent?: string
  /** Facebook click ID cookie (_fbc) — read from the browser if present. */
  fbc?: string
  /** Facebook browser ID cookie (_fbp) — read from the browser if present. */
  fbp?: string
}

export interface SendWebConversionEventArgs {
  pixelId: string
  accessToken: string
  eventName: string
  eventTime: number
  eventId?: string
  eventSourceUrl?: string
  userData: WebConversionUserData
  customData?: Record<string, unknown>
}

export async function sendWebConversionEvent(args: SendWebConversionEventArgs): Promise<void> {
  const userData: Record<string, string> = {}
  // em/ph are Meta's own field names for hashed email/phone — same
  // SHA-256-over-normalized-value convention as Custom Audiences.
  if (args.userData.email) userData.em = hashForAudience(args.userData.email, 'email')
  if (args.userData.phone) userData.ph = hashForAudience(args.userData.phone, 'phone')
  if (args.userData.clientIpAddress) userData.client_ip_address = args.userData.clientIpAddress
  if (args.userData.clientUserAgent) userData.client_user_agent = args.userData.clientUserAgent
  if (args.userData.fbc) userData.fbc = args.userData.fbc
  if (args.userData.fbp) userData.fbp = args.userData.fbp

  const res = await fetch(`${META_API_BASE}/${args.pixelId}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({
      data: [{
        event_name: args.eventName,
        event_time: args.eventTime,
        ...(args.eventId ? { event_id: args.eventId } : {}),
        action_source: 'website',
        ...(args.eventSourceUrl ? { event_source_url: args.eventSourceUrl } : {}),
        user_data: userData,
        ...(args.customData ? { custom_data: args.customData } : {}),
      }],
    }),
  })
  if (!res.ok) {
    await throwMetaError(res, `Failed to send ${args.eventName} to Meta's web Conversions API`)
  }
}

// ============================================================
// Connection test
// ============================================================

/** Lightweight "is this token + WABA valid" probe — mirrors
 *  verifyPhoneNumber's role for the WhatsApp config screen. */
export async function testMetaAdsConnection(args: { wabaId: string; accessToken: string }): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`${META_API_BASE}/${args.wabaId}?fields=id,name`, {
      headers: { Authorization: `Bearer ${args.accessToken}` },
    })
    if (!res.ok) {
      let message = `Meta rejected these credentials (HTTP ${res.status})`
      try {
        const data = (await res.json()) as MetaErrorResponse
        if (data.error?.message) message = data.error.error_user_msg || data.error.message
      } catch { /* keep fallback */ }
      return { ok: false, message }
    }
    const data = (await res.json()) as { name?: string }
    return { ok: true, message: data.name ? `Connected — ${data.name}` : 'Connected' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Unknown error contacting Meta' }
  }
}

// ============================================================
// Lead Ads
// ============================================================

export interface LeadFormSummary { id: string; name: string; page_id?: string }

/** Every Instant Form on a Page — the "Get fields"-style list a settings
 *  screen offers so the user just ticks which forms to sync. */
export async function fetchLeadForms(args: { pageId: string; accessToken: string }): Promise<LeadFormSummary[]> {
  const res = await fetch(`${META_API_BASE}/${args.pageId}/leadgen_forms?fields=id,name`, {
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!res.ok) await throwMetaError(res, 'Failed to fetch Lead Ads forms for this Page')
  const data = (await res.json()) as { data?: LeadFormSummary[] }
  return (data.data ?? []).map((f) => ({ ...f, page_id: args.pageId }))
}

export interface LeadFieldData { name: string; values: string[] }
export interface LeadDetail {
  id: string
  created_time: string
  ad_id?: string
  form_id?: string
  field_data: LeadFieldData[]
}

/** Full answers for one submission — called once per leadgen_id the
 *  webhook notifies us about, per Meta's documented two-step flow
 *  (webhook gives the ID, this fetches the actual data). */
export async function fetchLead(args: { leadId: string; accessToken: string }): Promise<LeadDetail> {
  const res = await fetch(`${META_API_BASE}/${args.leadId}?fields=id,created_time,ad_id,form_id,field_data`, {
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!res.ok) await throwMetaError(res, 'Failed to fetch lead details from Meta')
  return res.json()
}

/** Pulls a value out of a lead's field_data by Meta's field name — case-
 *  insensitive since forms mix "full_name"/"FULL_NAME" in the wild. */
export function getLeadField(lead: LeadDetail, fieldName: string): string | undefined {
  const match = lead.field_data.find((f) => f.name.toLowerCase() === fieldName.toLowerCase())
  return match?.values?.[0]
}

export interface AdTargetingPlatforms { publisher_platforms: string[] | null }

/**
 * Resolves an ad's publisher_platforms via its ad set — the ONLY way to
 * infer Facebook vs Instagram vs "mixed" for a Lead Ads submission, since
 * the lead object itself carries no platform field (confirmed against
 * Meta's Retrieving Leads docs — id/created_time/ad_id/form_id/field_data/
 * custom_disclaimer_responses/is_organic is the full list, nothing more).
 * An Advantage+/automatic-placement ad set returns more than one platform
 * (or none) here — that must be surfaced as "mixed", never guessed down
 * to a single platform.
 */
export async function fetchAdTargeting(args: { adId: string; accessToken: string }): Promise<AdTargetingPlatforms> {
  const res = await fetch(
    `${META_API_BASE}/${args.adId}?fields=adset{targeting{publisher_platforms}}`,
    { headers: { Authorization: `Bearer ${args.accessToken}` } },
  )
  if (!res.ok) await throwMetaError(res, 'Failed to fetch ad targeting from Meta')
  const data = (await res.json()) as { adset?: { targeting?: { publisher_platforms?: string[] } } }
  return { publisher_platforms: data.adset?.targeting?.publisher_platforms ?? null }
}

// ============================================================
// Ads Insights (spend/ROI dashboard)
// ============================================================

export interface AdInsights {
  spend: number
  impressions: number
  clicks: number
  cpc: number | null
  cpm: number | null
  date_start: string
  date_stop: string
  /** The ad account's currency (ISO code), when Meta sends it. */
  currency?: string | null
}

/** Campaign-level spend for the Ads dashboard — joined against real
 *  Lead/Deal outcomes by the caller, not by this function (Meta's own
 *  "roas" field only knows about Meta Pixel/App events, not this CRM's
 *  pipeline, so real ROI is computed in the dashboard route instead). */
export async function fetchAdAccountInsights(args: {
  adAccountId: string
  accessToken: string
  datePreset?: 'today' | 'yesterday' | 'last_7d' | 'last_30d' | 'this_month'
  /** Exact days, "YYYY-MM-DD", both inclusive; wins over datePreset.
   *  Meta reads them in the ad account's own time zone. */
  timeRange?: { since: string; until: string }
}): Promise<AdInsights | null> {
  const DAY = /^\d{4}-\d{2}-\d{2}$/
  const range = args.timeRange && DAY.test(args.timeRange.since) && DAY.test(args.timeRange.until)
    ? `time_range=${encodeURIComponent(JSON.stringify({ since: args.timeRange.since, until: args.timeRange.until }))}`
    : `date_preset=${args.datePreset ?? 'last_30d'}`
  const url = `${META_API_BASE}/${args.adAccountId}/insights?fields=spend,impressions,clicks,cpc,cpm,account_currency&${range}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${args.accessToken}` } })
  if (!res.ok) await throwMetaError(res, 'Failed to fetch ad account insights from Meta')
  const data = (await res.json()) as { data?: Array<Record<string, string>> }
  const row = data.data?.[0]
  if (!row) return null
  return {
    spend: Number(row.spend ?? 0),
    impressions: Number(row.impressions ?? 0),
    clicks: Number(row.clicks ?? 0),
    cpc: row.cpc ? Number(row.cpc) : null,
    cpm: row.cpm ? Number(row.cpm) : null,
    date_start: row.date_start ?? '',
    date_stop: row.date_stop ?? '',
    currency: /^[A-Z]{3}$/.test(row.account_currency ?? '') ? row.account_currency : null,
  }
}

// ============================================================
// Custom Audiences (retargeting a CRM Segment on Meta)
// ============================================================

/** Normalizes + SHA-256 hashes one value, Meta's own documented
 *  convention for Custom Audiences: lowercase + trim before hashing, no
 *  raw PII ever sent. Email and phone need different normalization, so
 *  the caller picks which via `kind`. */
function hashForAudience(raw: string, kind: 'email' | 'phone'): string {
  // Phone normalization reuses phone-utils.ts's sanitizePhoneForMeta —
  // found reimplemented here (a second digits-only regex) in the
  // full-app audit; both need the exact same E.164-digits-only shape.
  const normalized = kind === 'email' ? raw.trim().toLowerCase() : sanitizePhoneForMeta(raw)
  return createHash('sha256').update(normalized).digest('hex')
}

function normalizeAdAccountId(id: string): string {
  return id.startsWith('act_') ? id : `act_${id}`
}

/** Creates the Meta Custom Audience a Segment syncs into — called once;
 *  after that, addUsersToCustomAudience is called on every re-sync. */
export async function createCustomAudience(args: {
  adAccountId: string
  accessToken: string
  name: string
  description?: string
}): Promise<{ audienceId: string }> {
  const url = `${META_API_BASE}/${normalizeAdAccountId(args.adAccountId)}/customaudiences`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({
      name: args.name,
      description: args.description ?? 'Synced from WhatsApp CRM',
      subtype: 'CUSTOM',
      customer_file_source: 'USER_PROVIDED_ONLY',
    }),
  })
  if (!res.ok) await throwMetaError(res, 'Failed to create a Meta Custom Audience')
  const data = (await res.json()) as { id?: string }
  if (!data.id) throw new Error('Meta did not return a Custom Audience ID')
  return { audienceId: data.id }
}

/** Uploads (hashed, never raw) emails/phones into an existing audience.
 *  Safe to call repeatedly — Meta de-dupes matching users on its side. */
export async function addUsersToCustomAudience(args: {
  audienceId: string
  accessToken: string
  emails: string[]
  phones: string[]
}): Promise<{ uploaded: number }> {
  const schema: string[] = []
  const rows: string[][] = []
  const emails = args.emails.filter(Boolean)
  const phones = args.phones.filter(Boolean)

  if (emails.length) schema.push('EMAIL')
  if (phones.length) schema.push('PHONE')
  const count = Math.max(emails.length, phones.length)
  for (let i = 0; i < count; i++) {
    const row: string[] = []
    if (emails.length) row.push(emails[i] ? hashForAudience(emails[i], 'email') : '')
    if (phones.length) row.push(phones[i] ? hashForAudience(phones[i], 'phone') : '')
    rows.push(row)
  }
  if (rows.length === 0) return { uploaded: 0 }

  const res = await fetch(`${META_API_BASE}/${args.audienceId}/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ payload: { schema, data: rows } }),
  })
  if (!res.ok) await throwMetaError(res, 'Failed to upload users to the Meta Custom Audience')
  const data = (await res.json()) as { num_received?: number }
  return { uploaded: data.num_received ?? rows.length }
}

/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

import { mintFlowToken } from '@/lib/flows/flow-token'

const META_API_VERSION = GRAPH_API_VERSION
export const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

export interface MetaSendResult {
  messageId: string
}

export interface MetaPhoneInfo {
  id: string
  display_phone_number: string
  verified_name?: string
  quality_rating?: string
  /** Meta's real messaging tier for this number, e.g. "TIER_1K" —
   *  the cap on business-initiated conversations per rolling 24h.
   *  Surfaced in Settings > Channels > WhatsApp's connected view. */
  messaging_limit_tier?: string
}

interface MetaErrorResponse {
  error?: {
    message?: string
    code?: number
    error_subcode?: number
    type?: string
    error_user_title?: string
    error_user_msg?: string
    fbtrace_id?: string
  }
}

// Exported so other Graph API clients in this app (marketing-messages-api.ts,
// catalog-api.ts, payments-api.ts) can format errors the same way —
// classifyMetaError() (meta-error-codes.ts) regexes for the "(code X.Y)"
// suffix this appends, so any client that hand-rolls its own error message
// instead of reusing this silently loses rate-limit/auth-expired detection.
export async function throwMetaError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  try {
    const data = (await response.json()) as MetaErrorResponse
    const e = data.error
    if (e) {
      // Prefer the user-facing message Meta provides; fall back to the
      // technical message. Include the error code so support can look it up.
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
// Phone number / account
// ============================================================

export interface VerifyPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
}

/**
 * Verify a Meta phone number ID by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating, and the
 * portfolio messaging limit as messaging_limit_tier).
 */
export async function verifyPhoneNumber(
  args: VerifyPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args
  // messaging_limit_tier is deprecated (Oct 2025: one limit per business
  // portfolio); ask for whatsapp_business_manager_messaging_limit and keep
  // handing it on under the old name, which the settings screen reads.
  const url = `${META_API_BASE}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating,whatsapp_business_manager_messaging_limit`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as MetaPhoneInfo & { whatsapp_business_manager_messaging_limit?: unknown }
  const lim = data.whatsapp_business_manager_messaging_limit
  const tier = typeof lim === 'string' ? lim : (lim && typeof lim === 'object' ? (lim as { current_limit?: unknown }).current_limit : undefined)
  if (!data.messaging_limit_tier && typeof tier === 'string') data.messaging_limit_tier = tier
  return data
}

// ============================================================
// Business Profile (About/description/address/etc — Settings > WhatsApp)
// ============================================================
//
// Note: the profile PHOTO is deliberately read-only here. Cloud API only
// accepts a photo change via `profile_picture_handle`, obtained through
// Meta's separate Resumable Upload API (POST /{app-id}/uploads, then a
// second call with the raw bytes) — that needs the Meta App ID, which
// isn't collected anywhere in this app's WhatsApp setup today. Rather than
// half-build that, the UI shows the current photo (from profile_picture_url
// below, which Meta DOES return) with a link to WhatsApp Manager instead.

export interface WhatsAppBusinessProfile {
  about?: string
  address?: string
  description?: string
  email?: string
  profile_picture_url?: string
  websites?: string[]
  vertical?: string
}

const BUSINESS_PROFILE_FIELDS = 'about,address,description,email,profile_picture_url,websites,vertical'

export interface GetBusinessProfileArgs {
  phoneNumberId: string
  accessToken: string
}

export async function getWhatsAppBusinessProfile(
  args: GetBusinessProfileArgs
): Promise<WhatsAppBusinessProfile> {
  const { phoneNumberId, accessToken } = args
  const url = `${META_API_BASE}/${phoneNumberId}/whatsapp_business_profile?fields=${BUSINESS_PROFILE_FIELDS}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json()) as { data?: WhatsAppBusinessProfile[] }
  return data.data?.[0] ?? {}
}

/** Meta's fixed list of allowed business categories ("vertical"). */
export const WHATSAPP_BUSINESS_VERTICALS = [
  'UNDEFINED', 'OTHER', 'AUTO', 'BEAUTY', 'APPAREL', 'EDU', 'ENTERTAIN',
  'EVENT_PLAN', 'FINANCE', 'GROCERY', 'GOVT', 'HOTEL', 'HEALTH', 'NONPROFIT',
  'PROF_SERVICES', 'RETAIL', 'TRAVEL', 'RESTAURANT', 'NOT_A_BIZ',
] as const

export interface UpdateBusinessProfileArgs extends GetBusinessProfileArgs {
  profile: Partial<Omit<WhatsAppBusinessProfile, 'profile_picture_url'>>
}

export async function updateWhatsAppBusinessProfile(
  args: UpdateBusinessProfileArgs
): Promise<void> {
  const { phoneNumberId, accessToken, profile } = args
  const url = `${META_API_BASE}/${phoneNumberId}/whatsapp_business_profile`
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...profile }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string
}

export interface RegisterPhoneNumberResult {
  success: boolean
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args
  const url = `${META_API_BASE}/${phoneNumberId}/register`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  })

  if (response.ok) {
    return { success: true, alreadyRegistered: false }
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  let data: { error?: { message?: string; code?: number; error_subcode?: number } } = {}
  try {
    data = await response.json()
  } catch {
    /* keep empty */
  }
  const message = data.error?.message ?? `Meta API error: ${response.status}`
  if (/already.*registered/i.test(message)) {
    return { success: true, alreadyRegistered: true }
  }
  // The code travels with the error so a caller can tell a two-step PIN
  // mismatch (133005) — a number registered before with another PIN —
  // from everything else.
  throw Object.assign(new Error(message), { metaCode: data.error?.code })
}

/** Meta's code for "Two step verification PIN mismatch". */
export const PIN_MISMATCH_CODE = 133005

export function isPinMismatch(err: unknown): boolean {
  const e = err as { metaCode?: unknown; message?: unknown } | null
  return e?.metaCode === PIN_MISMATCH_CODE || /pin\s*mismatch/i.test(String(e?.message ?? ''))
}

/**
 * Set (or change) the number's two-step verification PIN with the
 * business token — POST /<PHONE_NUMBER_ID> { pin }. Needs no old PIN, so
 * a number registered earlier with a PIN nobody kept can be registered
 * again.
 */
export async function setTwoStepPin(args: { phoneNumberId: string; accessToken: string; pin: string }): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${encodeURIComponent(args.phoneNumberId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ pin: args.pin }),
  })
  if (!response.ok) await throwMetaError(response, `Could not set the two-step PIN: ${response.status}`)
}

export interface SubscribeWabaToAppArgs {
  wabaId: string
  accessToken: string
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

// ============================================================
// Embedded Signup — code-for-token exchange
// ============================================================
//
// After a tenant completes the Embedded Signup popup, the browser gets a
// short-lived (30s) `code` back, NOT a usable token. This is the one
// server-to-server call that turns it into a real "business token" —
// per Meta's Tech Provider onboarding docs: GET .../oauth/access_token
// with client_id/client_secret/code as query params.

export interface ExchangeEmbeddedSignupCodeArgs {
  appId: string
  appSecret: string
  code: string
}

export async function exchangeEmbeddedSignupCode(
  args: ExchangeEmbeddedSignupCodeArgs
): Promise<{ accessToken: string }> {
  const { appId, appSecret, code } = args
  // POSTed as a form, not put in the URL: the app secret then never sits
  // in a URL that a proxy or a log line could keep.
  const response = await fetch(`${META_API_BASE}/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: appId, client_secret: appSecret, code }).toString(),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { access_token?: string }
  if (!data.access_token) throw new Error('Meta did not return an access token for this code')
  return { accessToken: data.access_token }
}

export interface GetSubscribedAppsArgs {
  wabaId: string
  accessToken: string
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string
    name?: string
    link?: string
  }
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { data?: SubscribedApp[] }
  return data.data ?? []
}

// ============================================================
// Sending
// ============================================================

export interface SendTextMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  text: string
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  contextMessageId?: string
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text },
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio'

export interface SendMediaMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  kind: MediaKind
  /** Public URL Meta fetches at send time. Use this OR id — not both. */
  link?: string
  /** Meta media ID returned by uploadMediaToMeta. Use this OR link. */
  id?: string
  /** Optional caption — Meta caps at 1024 chars. Images, videos and
   *  documents accept it; audio does not, and one sent anyway is
   *  rejected outright (see sendMediaMessage). */
  caption?: string
  /** Document-only. Shown in the recipient's chat as the file name. */
  filename?: string
  contextMessageId?: string
}

/**
 * Upload a local file buffer to Meta's Media API and return the media_id.
 * The media_id can then be used in sendMediaMessage({ id }) — no public URL needed.
 */
export async function uploadMediaToMeta(args: {
  phoneNumberId: string
  accessToken: string
  fileBuffer: Buffer
  mimeType: string
  filename: string
}): Promise<string> {
  const { phoneNumberId, accessToken, fileBuffer, mimeType, filename } = args
  const url = `${META_API_BASE}/${phoneNumberId}/media`

  const form = new FormData()
  form.append('messaging_product', 'whatsapp')
  form.append('type', mimeType)
  form.append('file', new Blob([fileBuffer.buffer as ArrayBuffer], { type: mimeType }), filename)

  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta media upload error: ${response.status}`)
  }
  const data = await response.json() as { id: string }
  return data.id
}

/**
 * Send an image, video, document, or audio message.
 * Provide either `id` (from uploadMediaToMeta) or `link` (public HTTPS URL).
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs,
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, kind, link, id, caption, filename, contextMessageId } = args
  if (!link && !id) throw new Error('sendMediaMessage requires either link or id.')
  const url = `${META_API_BASE}/${phoneNumberId}/messages`

  const media: Record<string, unknown> = {}
  if (id) {
    media.id = id
  } else {
    media.link = link
  }
  // Audio is the one kind Meta refuses a caption on — it answers
  // `Unexpected key "caption" on param "audio"` (code 100) and sends
  // nothing. Dropped here rather than at each call site: every caller
  // passes the message text as the caption for all four kinds, so the
  // fix belongs where the difference actually is. A voice note has
  // nowhere to show a caption anyway.
  if (caption && kind !== 'audio') media.caption = caption
  if (kind === 'document' && filename) media.filename = filename

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: kind,
    [kind]: media,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface SendFlowMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** Meta WhatsApp Flow ID */
  flowId: string
  /** Button label the user taps to open the flow */
  flowCta: string
  /** Optional body text shown above the CTA button */
  bodyText?: string
  /** Optional header text */
  headerText?: string
  /** Optional footer text */
  footerText?: string
  /** Unique token per send — stored so you can correlate flow submissions back to this message. Auto-generated if omitted. */
  flowToken?: string
  /**
   * What WhatsApp does the moment the Flow opens.
   *
   * `navigate` shows the first screen straight from the message and never
   * contacts the endpoint — correct for a Flow that is only collecting
   * answers. `data_exchange` sends the endpoint an INIT request and
   * renders whatever screen and data come back, which is the only way a
   * dropdown filled from a table can have anything in it.
   *
   * Defaults to `navigate`, which is what every Flow used to send
   * unconditionally — and why the ones backed by a table opened blank.
   */
  flowAction?: 'navigate' | 'data_exchange'
}

/**
 * Send a WhatsApp Flows interactive message.
 * This opens the Meta Flow form when the user taps the CTA button.
 * The flow submission arrives via the data-exchange webhook independently.
 */
export async function sendFlowMessage(
  args: SendFlowMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    flowId,
    flowCta,
    bodyText = 'Tap the button below to open the form.',
    headerText,
    footerText,
    flowToken,
    flowAction = 'navigate',
  } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`

  const interactive: Record<string, unknown> = {
    type: 'flow',
    body: { text: bodyText },
    action: {
      name: 'flow',
      parameters: {
        flow_message_version: '3',
        // Signed for the recipient unless the caller brought its own
        // (the chatbot does, and records it on the run).
        flow_token: flowToken ?? mintFlowToken(to),
        flow_id: flowId,
        flow_cta: flowCta,
        // Meta rejects a data_exchange send that also carries a
        // flow_action_payload, and requires one when the action is
        // navigate. We send none either way: a navigate Flow opens on its
        // own first screen, and a data_exchange Flow is told which screen
        // to open by the endpoint's INIT reply.
        flow_action: flowAction,
      },
    },
  }
  if (headerText) {
    interactive.header = { type: 'text', text: headerText }
  }
  if (footerText) {
    interactive.footer = { text: footerText }
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive,
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

import type { MessageTemplate } from '@/types'
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder'

export interface SendTemplateMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  templateName: string
  language?: string
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[]
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; URL/COPY_CODE button values
   * in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string
  /** The sending account — a header file from /api/files/... must be its
   *  own (src/lib/whatsapp/media-ref.ts). Required (security review N5). */
  accountId: string
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
    accountId,
  } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  }

  if (template) {
    // A media header that is this app's own upload (/api/files/...) is a
    // path Meta cannot fetch — sent as a link it fails with "image.link is
    // not a valid URI". Every sender reaches Meta through here (Inbox,
    // chatbot, scheduled messages), so it is uploaded to Meta here and
    // sent by id. Public https links and ids pass through untouched.
    let headerMediaUrl = messageParams?.headerMediaUrl
    let headerMediaId = messageParams?.headerMediaId
    const mediaHeader =
      template.header_type === 'image' || template.header_type === 'video' || template.header_type === 'document'
    const headerLink = headerMediaUrl || template.header_media_url
    if (mediaHeader && !headerMediaId && headerLink && !/^https?:\/\//i.test(headerLink)) {
      const { resolveMediaRef } = await import('./media-ref')
      const ref = await resolveMediaRef(headerLink, phoneNumberId, accessToken, accountId)
      if (ref.id) {
        headerMediaId = ref.id
        headerMediaUrl = undefined
      } else {
        headerMediaUrl = ref.link
      }
    }
    const components = buildSendComponents(template, {
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
      bodyByName: messageParams?.bodyByName,
      headerText: messageParams?.headerText,
      headerMediaUrl,
      headerMediaId,
      headerFilename: messageParams?.headerFilename,
      buttonParams: messageParams?.buttonParams,
      recipient: to,
    })
    if (components.length > 0) {
      templatePayload.components = components
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ]
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: templatePayload,
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }

  const response = await fetch(url, {
    method: 'POST',
    // 30-second timeout prevents runBroadcast from hanging indefinitely
    // when Meta's API is unreachable or slow (expired token, network issue).
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

/**
 * Send a Marketing-category template through Meta's dedicated
 * `/marketing_messages` endpoint (Finding #10) instead of the standard
 * `/messages` endpoint — same request/response shape, Meta claims better
 * deliverability + richer analytics for this specific traffic. Only
 * ever call this once `checkMarketingMessagesEligibility()` (see
 * marketing-messages-api.ts) has confirmed the WABA is "ELIGIBLE" — the
 * caller (run-broadcast.ts) falls back to sendTemplateMessage()
 * transparently otherwise; this function itself doesn't check.
 */
export async function sendMarketingTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
  } = args
  const url = `${META_API_BASE}/${phoneNumberId}/marketing_messages`

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  }

  if (template) {
    const components = buildSendComponents(template, {
      body: messageParams?.body ?? params,
      bodyByName: messageParams?.bodyByName,
      headerText: messageParams?.headerText,
      headerMediaUrl: messageParams?.headerMediaUrl,
      headerMediaId: messageParams?.headerMediaId,
      buttonParams: messageParams?.buttonParams,
      recipient: to,
    })
    if (components.length > 0) {
      templatePayload.components = components
    }
  } else if (params && params.length > 0) {
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ]
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: templatePayload,
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }

  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta Marketing Messages API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface SendDirectMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  text: string
  category: 'utility' | 'authentication'
}

/**
 * Meta's Direct Send beta (Finding #08b) — confirmed via live docs: the
 * SAME `/messages` endpoint as a normal text send, just with a `category`
 * field added and no `template`/`type: 'template'` at all. Meta matches
 * or auto-generates a template behind the scenes. Still beta and gated
 * on explicit Meta partner-manager approval per WABA — only call this
 * when the resolved WhatsAppConfig has `direct_send_enabled: true`,
 * which itself only means "this tenant says they have that approval,"
 * not something this app can verify.
 */
export async function sendDirectMessage(args: SendDirectMessageArgs): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, category } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text },
    category,
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Direct Send failed: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components'
import { GRAPH_API_VERSION } from '@/lib/meta/versions'

export interface SubmitMessageTemplateArgs {
  wabaId: string
  accessToken: string
  payload: MetaTemplateSubmitPayload
}

export interface SubmitMessageTemplateResult {
  id: string
  status: string
  category?: string
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args
  const url = `${META_API_BASE}/${wabaId}/message_templates`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.')
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  }
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string
  accessToken: string
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components']
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category']
}

export interface EditMessageTemplateResult {
  success: boolean
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category } = args
  const body: Record<string, unknown> = { components }
  if (category) body.category = category
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json().catch(() => ({}))
  return { success: data?.success !== false }
}

export interface DeleteMessageTemplateArgs {
  wabaId: string
  accessToken: string
  name: string
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args
  const params = new URLSearchParams({ name })
  if (metaTemplateId) params.set('hsm_id', metaTemplateId)
  const url = `${META_API_BASE}/${wabaId}/message_templates?${params.toString()}`
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  // Already gone on Meta's side — deleted in WhatsApp Manager, say — is
  // a no-op: the local row should still be removed. Meta does not answer
  // that with a 404 but with a 400, code 100 and subcode 2593002 ("The
  // message template … wasn't found for this account"), so both are read.
  if (response.status === 404) return
  if (!response.ok) {
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: { code?: number; error_subcode?: number } } | null
    if (isTemplateNotFound(body?.error)) return
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

/** Meta's "no such template" error, as it answers a delete of one that
 *  has already gone. */
export function isTemplateNotFound(error: { code?: number; error_subcode?: number } | null | undefined): boolean {
  return error?.code === 100 && error?.error_subcode === 2593002
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string
  /** Visible label (≤ 20 chars per Meta). */
  title: string
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** The body text — what the customer reads above the buttons. */
  bodyText: string
  /** Optional plain-text header (≤ 60 chars). Ignored when headerMediaUrl is set — Meta allows only one header type. */
  headerText?: string
  /** Optional image/video/document header — takes priority over headerText when both are set. */
  headerMediaUrl?: string
  /** Required alongside headerMediaUrl. Note: Meta's interactive-button header does NOT support 'audio' (unlike send_media). */
  headerMediaType?: 'image' | 'video' | 'document'
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[]
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, headerText, headerMediaUrl, headerMediaType, footerText, buttons, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  // headerMediaUrl replaces the text header entirely, so only validate
  // headerText's length when it's actually going to be used.
  validateInteractiveHeaderFooter(headerMediaUrl ? undefined : headerText, footerText)
  if (headerMediaUrl && !headerMediaType) {
    throw new Error('headerMediaUrl requires headerMediaType (image/video/document).')
  }
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      `Interactive button message requires 1-${INTERACTIVE_LIMITS.maxButtons} buttons (got ${buttons.length}).`
    )
  }
  for (const btn of buttons) {
    if (!btn.id) throw new Error('Interactive button missing id.')
    if (!btn.title) throw new Error(`Interactive button "${btn.id}" missing title.`)
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Interactive button title "${btn.title}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
      )
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  }
  if (headerMediaUrl && headerMediaType) {
    interactive.header = { type: headerMediaType, [headerMediaType]: { link: headerMediaUrl } }
  } else if (headerText) {
    interactive.header = { type: 'text', text: headerText }
  }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface SendCtaUrlButtonArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  headerText?: string
  footerText?: string
  /** Visible label on the button (≤ 20 chars, same cap as reply buttons). */
  displayText: string
  /** Destination URL — must be http:// or https://. */
  url: string
  contextMessageId?: string
}

/**
 * Send a single WhatsApp "CTA URL" button — opens `url` in the customer's
 * browser when tapped. Unlike sendInteractiveButtons, WhatsApp never
 * delivers a webhook when this button is tapped (no button_reply event),
 * so callers must not wait for a reply — treat the send as fire-and-forget
 * and advance the flow immediately.
 */
export async function sendCtaUrlButton(
  args: SendCtaUrlButtonArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, headerText, footerText, displayText, url, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (!displayText) throw new Error('CTA URL button missing displayText.')
  if (displayText.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `CTA URL button displayText exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    )
  }
  if (!url) throw new Error('CTA URL button missing url.')
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`CTA URL button url must start with http:// or https:// (got "${url}").`)
  }

  const interactive: Record<string, unknown> = {
    type: 'cta_url',
    body: { text: bodyText },
    action: {
      name: 'cta_url',
      parameters: { display_text: displayText, url },
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const requestUrl = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(requestUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string
  /** Visible row title (≤ 24 chars per Meta). */
  title: string
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string
  rows: InteractiveListRow[]
}

export interface SendInteractiveListArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string
  headerText?: string
  footerText?: string
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[]
  contextMessageId?: string
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, buttonLabel, headerText, footerText, sections, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (!buttonLabel) throw new Error('Interactive list requires a buttonLabel.')
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive list buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    )
  }
  if (sections.length < 1 || sections.length > INTERACTIVE_LIMITS.maxListSections) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListSections} sections (got ${sections.length}).`
    )
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0)
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across all sections (got ${totalRows}).`
    )
  }
  const seenIds = new Set<string>()
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error('Interactive list row missing id.')
      if (seenIds.has(row.id)) {
        throw new Error(`Interactive list has duplicate row id "${row.id}".`)
      }
      seenIds.add(row.id)
      if (!row.title) throw new Error(`Interactive list row "${row.id}" missing title.`)
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          `Interactive list row title "${row.title}" exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`
        )
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          `Interactive list row description for "${row.id}" exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`
        )
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Catalog / Commerce messages
// ============================================================

const CATALOG_LIMITS = {
  maxMultiProductItems: 30,
  maxMultiProductSections: 10,
} as const

export interface SendCatalogMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  footerText?: string
  /** Product shown as the message's thumbnail; defaults to the catalog's own default thumbnail when omitted. */
  thumbnailProductRetailerId?: string
  contextMessageId?: string
}

/**
 * Send the account's entire connected catalog as a browsable message —
 * `interactive.type: 'catalog_message'`. Requires the WABA to have a
 * catalog connected in Commerce Manager; Meta resolves which catalog from
 * the WABA's own commerce settings, not from this call.
 */
export async function sendCatalogMessage(
  args: SendCatalogMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, bodyText, footerText, thumbnailProductRetailerId, contextMessageId } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(undefined, footerText)

  const interactive: Record<string, unknown> = {
    type: 'catalog_message',
    body: { text: bodyText },
    action: {
      name: 'catalog_message',
      ...(thumbnailProductRetailerId
        ? { parameters: { thumbnail_product_retailer_id: thumbnailProductRetailerId } }
        : {}),
    },
  }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface SendSingleProductMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  catalogId: string
  productRetailerId: string
  bodyText?: string
  footerText?: string
  contextMessageId?: string
}

/**
 * Highlight one product — `interactive.type: 'product'`. bodyText/footerText
 * are optional here (unlike other interactive types); when omitted, WhatsApp
 * renders just the product card.
 */
export async function sendSingleProductMessage(
  args: SendSingleProductMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, catalogId, productRetailerId, bodyText, footerText, contextMessageId } = args
  if (!catalogId) throw new Error('sendSingleProductMessage requires catalogId.')
  if (!productRetailerId) throw new Error('sendSingleProductMessage requires productRetailerId.')
  if (bodyText) validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(undefined, footerText)

  const interactive: Record<string, unknown> = {
    type: 'product',
    action: { catalog_id: catalogId, product_retailer_id: productRetailerId },
  }
  if (bodyText) interactive.body = { text: bodyText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface MultiProductSection {
  title?: string
  productRetailerIds: string[]
}

export interface SendMultiProductMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  catalogId: string
  headerText: string
  bodyText: string
  footerText?: string
  /** Up to 10 sections, up to 30 products total across all sections. */
  sections: MultiProductSection[]
  contextMessageId?: string
}

/**
 * Send a curated, sectioned pick of up to 30 products —
 * `interactive.type: 'product_list'`. This is the message type that lets
 * a customer build a cart entirely inside WhatsApp: tapping products adds
 * them to WhatsApp's own native cart, no cart API on this side.
 */
export async function sendMultiProductMessage(
  args: SendMultiProductMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, catalogId, headerText, bodyText, footerText, sections, contextMessageId } = args
  if (!catalogId) throw new Error('sendMultiProductMessage requires catalogId.')
  if (!headerText) throw new Error('sendMultiProductMessage requires headerText.')
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (sections.length < 1 || sections.length > CATALOG_LIMITS.maxMultiProductSections) {
    throw new Error(
      `Multi-product message requires 1-${CATALOG_LIMITS.maxMultiProductSections} sections (got ${sections.length}).`
    )
  }
  const totalItems = sections.reduce((sum, s) => sum + s.productRetailerIds.length, 0)
  if (totalItems < 1 || totalItems > CATALOG_LIMITS.maxMultiProductItems) {
    throw new Error(
      `Multi-product message requires 1-${CATALOG_LIMITS.maxMultiProductItems} products total across all sections (got ${totalItems}).`
    )
  }
  for (const section of sections) {
    if (section.productRetailerIds.length < 1) {
      throw new Error(`Multi-product section "${section.title || '(untitled)'}" has no products.`)
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'product_list',
    header: { type: 'text', text: headerText },
    body: { text: bodyText },
    action: {
      catalog_id: catalogId,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        product_items: s.productRetailerIds.map((id) => ({ product_retailer_id: id })),
      })),
    },
  }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error('Interactive message requires bodyText.')
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      `Interactive bodyText exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`
    )
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined,
): void {
  if (headerText && headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    throw new Error(
      `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`
    )
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      `Interactive footerText exceeds ${INTERACTIVE_LIMITS.footerMaxLength} chars.`
    )
  }
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string
  accessToken: string
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string }> {
  const { mediaId, accessToken } = args
  // An id, never a path: this reaches Graph with the account's token.
  if (!isMediaId(mediaId)) throw new Error('Not a WhatsApp media id')
  const response = await fetch(`${META_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`)
  }
  const data = await response.json()
  if (!data.url) throw new Error('Media URL not found in Meta response')
  return { url: data.url, mimeType: data.mime_type || 'application/octet-stream' }
}

/** A Graph media id: letters, digits, `_ . -` only — no `/ ? #`, no `..`. */
export function isMediaId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(id) && !id.includes('..')
}

const META_MEDIA_HOSTS = ['fbsbx.com', 'fbcdn.net', 'whatsapp.net', 'facebook.com']

/** https, on a Meta media domain (or a subdomain of one). */
export function isMetaMediaHost(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false
  const host = u.hostname.toLowerCase()
  return META_MEDIA_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))
}

export interface DownloadMediaArgs {
  downloadUrl: string
  accessToken: string
}

/**
 * Fetch the binary bytes for a media URL obtained from getMediaUrl.
 * Step two of the media-proxy flow.
 */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const { downloadUrl, accessToken } = args
  // The token goes only to Meta's own media hosts — never to whatever URL
  // an answer happened to carry.
  if (!isMetaMediaHost(downloadUrl)) throw new Error('Media download refused: not a Meta media address')
  const response = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new Error(`Media download failed: ${response.status}`)
  }
  const contentType =
    response.headers.get('content-type') || 'application/octet-stream'
  const buffer = Buffer.from(await response.arrayBuffer())
  return { buffer, contentType }
}

export interface TypingIndicatorArgs {
  phoneNumberId: string
  accessToken: string
  /** The inbound message's wamid. Meta ties the indicator to a specific
   *  received message; there is no way to start typing out of nowhere. */
  messageId: string
}

/**
 * Blue ticks plus the "typing…" bubble, in one call.
 *
 * Why it matters more than it looks: the assistant takes a few seconds to
 * retrieve, call tools and generate, and for those seconds the customer
 * sees a message that has not even been marked read. That reads as
 * nobody being there. The same wait behind a typing bubble reads as
 * somebody writing — the reply is not faster, but it stops feeling
 * abandoned, which is most of what "too slow" actually means.
 *
 * Meta clears the indicator when a message is sent or after about 25
 * seconds, whichever comes first, so there is nothing to turn off. The
 * indicator cannot be sent on its own either — it rides on marking a
 * specific inbound message as read, which is why this takes a wamid.
 */
export async function sendTypingIndicator(
  args: TypingIndicatorArgs,
): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: args.messageId,
      typing_indicator: { type: 'text' },
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Typing indicator failed: ${response.status}`)
  }
}

/**
 * The phone number ids under a WABA that this token can see. Used to
 * prove a browser-supplied (wabaId, phoneNumberId) pair really belongs to
 * what the person granted, before anything is saved.
 */
/**
 * The WABA's numbers with what coexistence needs: is_on_biz_app is true
 * for a number also used in the WhatsApp Business app.
 */
export async function listWabaPhoneNumbers(args: { wabaId: string; accessToken: string }): Promise<Array<{ id: string; onBizApp: boolean }>> {
  const out: Array<{ id: string; onBizApp: boolean }> = []
  let url: string | null = `${META_API_BASE}/${encodeURIComponent(args.wabaId)}/phone_numbers?fields=id,is_on_biz_app,platform_type&limit=100`
  for (let page = 0; url && page < 5; page++) {
    const response: Response = await fetch(url, { headers: { Authorization: `Bearer ${args.accessToken}` }, cache: 'no-store' })
    if (!response.ok) await throwMetaError(response, `Could not list the WhatsApp account's numbers: ${response.status}`)
    const data = (await response.json()) as { data?: Array<{ id?: string; is_on_biz_app?: boolean }>; paging?: { next?: string } }
    for (const row of data.data ?? []) if (row.id) out.push({ id: String(row.id), onBizApp: row.is_on_biz_app === true })
    url = data.paging?.next && data.paging.next.startsWith(META_API_BASE) ? data.paging.next : null
  }
  return out
}

export async function listWabaPhoneNumberIds(args: { wabaId: string; accessToken: string }): Promise<string[]> {
  const ids: string[] = []
  let url: string | null = `${META_API_BASE}/${encodeURIComponent(args.wabaId)}/phone_numbers?fields=id&limit=100`
  for (let page = 0; url && page < 5; page++) {
    const response: Response = await fetch(url, { headers: { Authorization: `Bearer ${args.accessToken}` }, cache: 'no-store' })
    if (!response.ok) await throwMetaError(response, `Could not list the WhatsApp account's numbers: ${response.status}`)
    const data = (await response.json()) as { data?: Array<{ id?: string }>; paging?: { next?: string } }
    for (const row of data.data ?? []) if (row.id) ids.push(String(row.id))
    url = data.paging?.next && data.paging.next.startsWith(META_API_BASE) ? data.paging.next : null
  }
  return ids
}

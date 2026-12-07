import { NextResponse } from 'next/server'
import { describeFlowSubmission } from '@/lib/flows/describe-submission'
import { prisma } from '@/lib/db'
import { recordAdTouch, referralFromWhatsApp } from '@/lib/ads/attribution'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { checkMetaWebhookSignature, logSignatureCheck } from '@/lib/whatsapp/webhook-signature'
import { whatsappWebhookSecrets } from '@/lib/whatsapp/webhook-secrets'
import { sameToken } from '@/lib/social/webhook-secrets'
import { noteDelivered, noteRejected } from '@/lib/whatsapp/webhook-health'
import { attributeBroadcastReply } from '@/lib/broadcasts/replies'
import { applyMessageStatus, isValidStatusTransition } from '@/lib/whatsapp/message-status'
import { recordMessageCost, type MetaPricing } from '@/lib/whatsapp/message-cost'
import { optOutIntent } from '@/lib/broadcasts/rules'
import { getBroadcastSettings } from '@/lib/broadcasts/settings'
import { applyMetaUserPreferences, setMarketingConsent, CONSENT_REPLY, type MetaUserPreference } from '@/lib/broadcasts/opt-out'
import { failureText } from '@/lib/whatsapp/meta-error-codes'
import { applyVerifyWhatsAppStatus } from '@/lib/verify/wa-status'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { autoReplyToMessage } from '@/lib/ai/auto-reply'
import { sendNewContactAlert } from '@/lib/contacts/new-contact-alert'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { isCsatReply, recordFeedback } from '@/lib/ai/csat'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'
import {
  handleAccountAlertChange,
  isAccountAlertField,
} from '@/lib/whatsapp/account-webhook'
import { emitToAccount } from '@/lib/socket'
import { handleCoexistenceChange, isCoexistenceField } from '@/lib/whatsapp/coexistence'
import { assignByNumber } from '@/lib/whatsapp/number-settings'
import { shouldReleaseOnReturn } from '@/lib/agents/presence'
import { transcribeInboundAudio } from '@/lib/whatsapp/audio-transcription'
import { readInboundImage, type InboundImageReading } from '@/lib/whatsapp/image-understanding'
import { imageSettingsFor } from '@/lib/ai/image-settings'
import { assistantMessageForImage, isImageType } from '@/lib/ai/image-reading'
import { checkRateLimit } from '@/lib/rate-limit'
import { processInboundOrder } from '@/lib/whatsapp/order-processing'
import { isCallWebhookField, parseCallWebhook } from '@/lib/whatsapp/calling-api'
import {
  handleCallEvent,
  resolveCallCredentials,
  forwardCallWebhook,
} from '@/lib/whatsapp/call-handler'
import { isContactBlocked, checkForFlood } from '@/lib/whatsapp/spam-guard'
import { autoCreateLead } from '@/lib/leads/auto-create'
import { webhookRejected } from '@/lib/audit/actors'
import { refreshBroadcastCounts } from '@/lib/broadcasts/counts'
import {
  bsuidFromWebhook,
  handleSystemChange,
  isBsuidSystemChange,
  rememberBsuid,
  validUserId,
  warnBsuidOnlyOnce,
  type Bsuid,
} from '@/lib/whatsapp/bsuid'

/** Why nothing was sent, in words rather than a reason code. These are
 *  read by whoever is looking at pm2 logs asking why a customer got no
 *  answer, which is rarely the person who wrote the code. */
const AUTO_REPLY_HINTS: Record<string, string> = {
  skipped_disabled: ' — "Answer messages no chatbot matched" is off in the Chatbots page.',
  skipped_channel: ' — this channel is not in the auto-reply channel list.',
  skipped_agent_active:
    ' — the conversation is assigned to an agent, who is expected to answer it. Unassign it to let the assistant take over again.',
  skipped_turn_limit: ' — the per-conversation reply limit was reached; it handed over instead.',
  skipped_budget: " — this month's AI budget (Settings → AI Config → Usage) is used up; it handed over instead.",
  skipped_no_message: ' — the message had no text to answer (an unreadable voice note, or media with no caption).',
  failed: ' — the send or a database read failed; see the error above.',
}

interface WhatsAppMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /** Customer shared a delivery address via WhatsApp's address message type. */
  address?: {
    name?: string
    phone_number?: string
    house_number?: string
    floor_number?: string
    tower_number?: string
    building_name?: string
    address?: string
    street?: string
    landmark_area?: string
    city?: string
    state?: string
    zip_code?: string
    country?: string
    country_code?: string
    type?: string
  }
  /** Customer shared one or more vCard-style contact cards. */
  contacts?: Array<{
    name: { formatted_name: string; first_name?: string; last_name?: string }
    phones?: Array<{ phone?: string; type?: string; wa_id?: string }>
    emails?: Array<{ email?: string; type?: string }>
    org?: { company?: string; title?: string; department?: string }
  }>
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent, OR completes a WhatsApp Flow we sent (nfm_reply).
   */
  interactive?: {
    type: 'button_reply' | 'list_reply' | 'nfm_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
    /** Present when the customer submits a WhatsApp Flow's final screen. */
    nfm_reply?: { response_json: string; body?: string; name?: string }
  }
  /**
   * Present when the customer taps a quick-reply button on a template message.
   * (Distinct from `interactive` which is for interactive list/button messages.)
   */
  button?: { payload: string; text: string }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
  /**
   * Present ONLY on the customer's first message when the conversation
   * started from a Click-to-WhatsApp ad — `ctwa_clid` is Meta's own
   * per-click attribution token, needed later to report a real outcome
   * (qualified lead, closed deal) back via the Conversions API for
   * Business Messaging. Never present on later messages in the thread.
   */
  referral?: {
    source_url?: string
    source_id?: string
    source_type?: string
    headline?: string
    body?: string
    media_type?: string
    image_url?: string
    ctwa_clid?: string
  }
  /**
   * Present when the customer submits a cart from a catalog/product_list
   * message we sent — WhatsApp's cart is entirely native to their app,
   * this is the only signal this app ever sees of it: the finished order.
   */
  order?: {
    catalog_id: string
    product_items: Array<{ product_retailer_id: string; quantity: string; item_price?: string; currency?: string }>
    text?: string
  }
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name: string }
        wa_id: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
        /** On a "failed" status: why (131049, 131050, …). */
        errors?: Array<{ code?: number; title?: string; message?: string }>
        pricing?: MetaPricing
      }>
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch all whatsapp configs to check verify tokens
    let configs: { id: string; verify_token: string | null }[]
    try {
      configs = await prisma.whatsAppConfig.findMany({
        select: { id: true, verify_token: true },
      })
    } catch (err) {
      console.error('Error fetching configs for verification:', err)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    let matchedConfig: { id: string; verify_token: string | null } | null = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (sameToken(verifyToken, decrypt(config.verify_token))) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (matchedConfig.verify_token && isLegacyFormat(matchedConfig.verify_token)) {
        void prisma.whatsAppConfig.update({
          where: { id: matchedConfig.id },
          data: { verify_token: encrypt(verifyToken) },
        }).catch((err: unknown) => {
          console.warn(
            '[webhook] verify_token GCM upgrade failed:',
            err instanceof Error ? err.message : err,
          )
        })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text()
  const signature = request.headers.get('x-hub-signature-256')

  const check = checkMetaWebhookSignature(rawBody, signature, await whatsappWebhookSecrets())
  if (check !== 'ok') {
    // Logged and remembered so Settings → WhatsApp can say "Meta is
    // sending, but this server turns it away" instead of "connected".
    logSignatureCheck(check, signature)
    noteRejected(check)
    webhookRejected('whatsapp', null, `signature_${check}`)
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events. Meta retries for up to 7 days,
    // so messages refused meanwhile still arrive once it is fixed.
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  noteDelivered(body)

  // Process asynchronously so we can ack Meta within their timeout.
  // The raw bytes travel with the parsed body: forwarding a call has to
  // hand on exactly what Meta signed, and re-encoding it would break the
  // receiver's signature check.
  processWebhook(body, { rawBody, signature }).catch((error) => {
    console.error('Error processing webhook:', error)
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processWebhook(
  body: { entry?: WhatsAppWebhookEntry[] },
  /** Optional so nothing else that calls this has to care; without it
   *  no call is forwarded, which is how this behaved before. */
  original?: { rawBody: string; signature: string | null },
) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
        )
        continue
      }

      // Coexistence (WhatsApp Business app + CRM on one number): messages
      // sent from the phone, past chat history and the phone's contacts.
      // Stored first, processed after; never starts the AI, a flow or a
      // 24-hour window (src/lib/whatsapp/coexistence.ts).
      if (isCoexistenceField(change.field)) {
        await handleCoexistenceChange(change.field, change.value as unknown)
        continue
      }

      // Account/phone-number-level alerts (quality changes, Meta account
      // alerts, display-name review decisions, account review decisions,
      // security events) — also a different value shape per field, and
      // none of them carry messages/statuses, so without this branch they
      // silently fall through the checks below and do nothing at all.
      if (isAccountAlertField(change.field)) {
        await handleAccountAlertChange(
          { field: change.field, value: change.value as unknown },
          entry.id,
        )
        continue
      }

      // Voice calls. Their own field, their own value shape, and they
      // carry neither messages nor statuses — so without this branch
      // they fall through every check below and are dropped, which is
      // exactly what happened to template events before they got theirs.
      if (isCallWebhookField(change.field)) {
        const events = parseCallWebhook(change.value)
        const phoneNumberId = (change.value as { metadata?: { phone_number_id?: string } })?.metadata
          ?.phone_number_id
        if (!phoneNumberId || events.length === 0) {
          console.warn('[calls] webhook arrived with no phone_number_id or no call in it')
          continue
        }
        const creds = await resolveCallCredentials(phoneNumberId)
        if (!creds) {
          console.warn(`[calls] no WhatsApp config for phone_number_id ${phoneNumberId}`)
          continue
        }
        // Started before this app's own work. Meta allows roughly
        // thirty seconds to answer a call, and whatever actually picks
        // it up should not spend any of that waiting on bookkeeping.
        if (original) {
          void forwardCallWebhook({
            accountId: creds.accountId,
            rawBody: original.rawBody,
            signature: original.signature,
          })
        }

        for (const event of events) {
          await handleCallEvent({
            accountId: creds.accountId,
            phoneNumberId,
            accessToken: creds.accessToken,
            event,
          })
        }
        continue
      }

      const value = change.value

      // The customer pressed "Stop promotions" (or "Resume") on a
      // marketing message — Meta's own opt-out, src/lib/broadcasts/opt-out.ts.
      // Needs the user_preferences field subscribed on the Meta app.
      const prefs = (value as { user_preferences?: unknown }).user_preferences
      if (Array.isArray(prefs)) {
        await applyMetaUserPreferences(value.metadata?.phone_number_id, prefs as MetaUserPreference[]).catch((err) =>
          console.error('[opt-out] user_preferences failed:', err instanceof Error ? err.message : err),
        )
        if (!value.messages) continue
      }

      // Handle status updates
      if (value.statuses) {
        // Which business owns the number this event came in on. An event for
        // a number we cannot place (none, or more than one business) changes
        // nothing: it is not provably ours.
        const statusAccountId = await accountForPhoneNumber(value.metadata?.phone_number_id)
        if (statusAccountId) {
          for (const status of value.statuses) {
            await handleStatusUpdate(status, statusAccountId)
          }
        }
      }

      // A customer changed number or WhatsApp user id (BSUID, Meta 2026).
      // Arrives as messages[].type "system", possibly with no contacts[], so
      // handled before the guard below; skipped in the message loop.
      if (value.messages?.some(isBsuidSystemChange)) {
        const sysAccountId = await accountForPhoneNumber(value.metadata?.phone_number_id)
        if (sysAccountId) {
          for (const m of value.messages) {
            if (!isBsuidSystemChange(m)) continue
            const r = await handleSystemChange(sysAccountId, m)
            console.log(`[bsuid] ${r.kind}: contact ${r.contactId ?? '-'} phone ${r.phoneChanged} user_id ${r.userIdChanged}${r.reason ? ` (${r.reason})` : ''}`)
          }
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue

      const phoneNumberId = value.metadata.phone_number_id

      // Find user's config by phone_number_id. Distinguish 0-rows from
      // ≥2 rows so operators see the real cause in logs.
      let configRows: {
        id: string
        account_id: string
        user_id: string
        access_token: string
        phone_number_id: string
      }[]
      try {
        configRows = await prisma.whatsAppConfig.findMany({
          where: { phone_number_id: phoneNumberId },
          select: {
            id: true,
            account_id: true,
            user_id: true,
            access_token: true,
            phone_number_id: true,
          },
        })
      } catch (err) {
        console.error(
          'Error fetching whatsapp_config for phone_number_id:',
          phoneNumberId,
          err
        )
        continue
      }

      if (!configRows || configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId)
        continue
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
          'Account owners:',
          configRows.map((r) => `${r.account_id} (admin ${r.user_id})`)
        )
        continue
      }

      const config = configRows[0]
      const decryptedAccessToken = decrypt(config.access_token)

      const bsuidByPhone = bsuidFromWebhook(value)

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts[i] || value.contacts[0]

        if (isBsuidSystemChange(message)) continue
        const fromUserId = validUserId((message as { from_user_id?: unknown }).from_user_id)
        // A customer with a username may come with no phone. Not stored yet:
        // sending to BSUID-only customers is a later step.
        if (!normalizePhone(message.from ?? '') && fromUserId) {
          warnBsuidOnlyOnce()
          continue
        }
        const known = bsuidByPhone.get(normalizePhone(message.from ?? ''))
        const bsuid: Bsuid | undefined = known ?? (fromUserId ? { userId: fromUserId, username: null } : undefined)

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken,
          config.phone_number_id,
          config.id,
          bsuid
        )
      }
    }
  }
}

// The status ladder (pending → sent → delivered → read → replied, and
// "failed" only before delivery) lives in src/lib/whatsapp/message-status.ts,
// shared by messages and broadcast recipients.

/** The one business that owns this WhatsApp number, or null when the number
 *  is unknown or shared (logged, so the cause is visible). */
async function accountForPhoneNumber(phoneNumberId: string | undefined): Promise<string | null> {
  if (!phoneNumberId) return null
  try {
    const rows = await prisma.whatsAppConfig.findMany({
      where: { phone_number_id: phoneNumberId },
      select: { account_id: true },
    })
    if (rows.length === 1) return rows[0].account_id
    console.error(
      rows.length === 0
        ? `[status] no business owns phone_number_id ${phoneNumberId}; status ignored`
        : `[status] ${rows.length} businesses share phone_number_id ${phoneNumberId}; status ignored`,
    )
  } catch (err) {
    console.error('[status] could not place the number for a status update:', err)
  }
  return null
}

async function handleStatusUpdate(
  status: {
    id: string
    status: string
    timestamp: string
    recipient_id: string
    errors?: Array<{ code?: number; title?: string; message?: string }>
    /** What Meta will charge for this message (category and type, never the price). */
    pricing?: MetaPricing
  },
  accountId: string,
) {
  // 1) Our message: forward only, and the open Inbox hears at once
  //    (src/lib/whatsapp/message-status.ts) — blue ticks used to wait for
  //    the chat to be reopened.
  try {
    await applyMessageStatus(status.id, status.status, accountId)
  } catch (err) {
    console.error('Error updating message status:', err)
  }

  // 1a) What this message cost: Meta's pricing category and type, priced from
  //     its rate card. Never allowed to break the status handling.
  try {
    await recordMessageCost({
      accountId,
      wamid: status.id,
      status: status.status,
      timestamp: new Date(parseInt(status.timestamp, 10) * 1000),
      recipient: status.recipient_id,
      pricing: status.pricing,
    })
  } catch (err) {
    console.error('Error recording message cost:', err)
  }

  // 1b) A "check your details" link: delivered, read, or why it failed.
  try {
    await applyVerifyWhatsAppStatus(status)
  } catch (err) {
    console.error('Error updating verification status:', err)
  }

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  const tsIso = new Date(parseInt(status.timestamp) * 1000)

  let recipient: { id: string; status: string; broadcast_id: string; broadcast: { account_id: string } } | null
  try {
    recipient = await prisma.broadcastRecipient.findUnique({
      where: { whatsapp_message_id: status.id },
      select: { id: true, status: true, broadcast_id: true, broadcast: { select: { account_id: true } } },
    })
  } catch (err) {
    console.error('Error fetching broadcast recipient:', err)
    return
  }
  if (!recipient) return // message wasn't part of a broadcast — fine
  // Another business's broadcast: not this event's to change.
  if (recipient.broadcast.account_id !== accountId) return

  // Guard transitions — forward-only on the success ladder.
  if (!isValidStatusTransition(recipient.status, status.status)) return

  const update: Record<string, unknown> = { status: status.status }
  if (status.status === 'sent') update.sent_at = tsIso
  if (status.status === 'delivered') update.delivered_at = tsIso
  if (status.status === 'read') update.read_at = tsIso
  // A failure Meta reports later keeps its reason — "(code 131049)" and
  // the like — so the report can say why, and a retry knows whether to.
  if (status.status === 'failed') update.error_message = failureText(status.errors)

  try {
    await prisma.broadcastRecipient.update({
      where: { id: recipient.id },
      data: update,
    })
  } catch (err) {
    console.error('Error updating broadcast recipient status:', err)
    return
  }

  // Recounted from the recipients rather than added to — a status Meta
  // delivers twice used to count twice. See lib/broadcasts/counts.ts.
  try {
    await refreshBroadcastCounts(recipient.broadcast_id)
  } catch (err) {
    console.error('Error refreshing broadcast counts:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent.
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  try {
    const row = await prisma.message.findFirst({
      where: { message_id: metaId, conversation_id: conversationId },
      select: { id: true },
    })
    return row?.id ?? null
  } catch (err) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    try {
      await prisma.messageReaction.deleteMany({
        where: {
          message_id: targetInternalId,
          actor_type: 'customer',
          actor_id: contactId,
        },
      })
    } catch (err) {
      console.error('[webhook] reaction delete failed:', err instanceof Error ? err.message : err)
    }
    return
  }

  try {
    await prisma.messageReaction.upsert({
      where: {
        message_id_actor_type_actor_id: {
          message_id: targetInternalId,
          actor_type: 'customer',
          actor_id: contactId,
        },
      },
      create: {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      update: { emoji: reaction.emoji },
    })
  } catch (err) {
    console.error('[webhook] reaction upsert failed:', err instanceof Error ? err.message : err)
  }
}

/** Meta ids of inbound messages seen in the last few minutes, oldest
 *  first. Bounded, so it can never grow with traffic. */
const recentInboundIds = new Set<string>()
const RECENT_INBOUND_MAX = 2000

function rememberInboundId(id: string) {
  recentInboundIds.add(id)
  if (recentInboundIds.size > RECENT_INBOUND_MAX) {
    const oldest = recentInboundIds.values().next().value
    if (oldest !== undefined) recentInboundIds.delete(oldest)
  }
}

async function processMessage(
  message: WhatsAppMessage,
  contact: { profile: { name: string }; wa_id: string },
  // Tenancy. Resolved from the matched whatsapp_config row.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK.
  configOwnerUserId: string,
  accessToken: string,
  phoneNumberId: string,
  // The specific WhatsAppConfig row this message arrived on (Finding #14).
  whatsappConfigId: string,
  // The customer's WhatsApp user id (BSUID) / username, when Meta sent one.
  bsuid?: Bsuid
) {
  const senderPhone = normalizePhone(message.from)
  const contactName = contact.profile.name

  const adminAudioId = message.type === 'audio' ? message.audio?.id : undefined

  // Lead AI "ask the owner": a staff number's tap on one of its signed
  // buttons ("lad:…"), or a text / voice note quoting one of its asks, is the
  // answer — checked before Admin Chat and the customer path. Anything else
  // (every customer reply, any other text) goes on exactly as before.
  const decisionButtonId =
    message.type === 'interactive' ? (message.interactive?.button_reply?.id ?? message.interactive?.list_reply?.id) : undefined
  const quoted = message.context?.id
  if (decisionButtonId?.startsWith('lad:') || (quoted && ((message.type === 'text' && message.text?.body) || adminAudioId))) {
    const { handleWhatsAppStaffMessage } = await import('@/lib/lead-agent/decisions/inbound')
    const consumed = await handleWhatsAppStaffMessage({
      accountId,
      senderPhone,
      buttonId: decisionButtonId,
      repliedToMessageId: quoted,
      messageKey: `lad:${message.id}`,
      text: message.text?.body,
      ...(adminAudioId
        ? {
            audio: async () => {
              const { getMediaUrl, downloadMedia } = await import('@/lib/whatsapp/meta-api')
              const { url, mimeType } = await getMediaUrl({ mediaId: adminAudioId, accessToken })
              const { buffer } = await downloadMedia({ downloadUrl: url, accessToken })
              return { buffer, mimeType }
            },
          }
        : {}),
      send: async (text) => {
        const { sendTextMessage } = await import('@/lib/whatsapp/meta-api')
        await sendTextMessage({ phoneNumberId, accessToken, to: message.from, text })
      },
      from: { phoneNumberId, accessToken },
    }).catch((err) => {
      console.error('[lead-decisions] whatsapp handling failed:', err instanceof Error ? err.message : err)
      return false
    })
    if (consumed) return
  }

  // Admin Chat first: an enrolled admin's keyword, code or question is
  // answered there and never becomes a contact, lead or chat.
  if ((message.type === 'text' && message.text?.body) || adminAudioId) {
    const { handleAdminChatInbound } = await import('@/lib/admin-chat/engine')
    const consumed = await handleAdminChatInbound({
      accountId,
      channel: 'whatsapp',
      senderKey: senderPhone,
      text: message.text?.body ?? '',
      messageKey: `wa:${message.id}`,
      reply: async (text) => {
        const { sendTextMessage } = await import('@/lib/whatsapp/meta-api')
        await sendTextMessage({ phoneNumberId, accessToken, to: message.from, text })
      },
      ...(adminAudioId
        ? {
            audio: async () => {
              const { getMediaUrl, downloadMedia } = await import('@/lib/whatsapp/meta-api')
              const { url, mimeType } = await getMediaUrl({ mediaId: adminAudioId, accessToken })
              const { buffer } = await downloadMedia({ downloadUrl: url, accessToken })
              return { buffer, mimeType }
            },
          }
        : {}),
      replyVoice: async (mp3) => {
        const { uploadMediaToMeta, sendMediaMessage } = await import('@/lib/whatsapp/meta-api')
        const id = await uploadMediaToMeta({ phoneNumberId, accessToken, fileBuffer: mp3, mimeType: 'audio/mpeg', filename: 'reply.mp3' })
        await sendMediaMessage({ phoneNumberId, accessToken, to: message.from, kind: 'audio', id })
      },
    }).catch((err) => {
      console.error('[admin-chat] whatsapp handling failed:', err)
      return false
    })
    if (consumed) return
  }

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName
  )
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact
  if (bsuid) {
    // Best effort; never holds up or fails the message.
    void rememberBsuid(accountId, contactRecord.id, bsuid.userId, bsuid.username).catch(() => {})
  }

  // Find or create conversation
  const conversation = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id,
    whatsappConfigId
  )
  if (!conversation) return

  // Reactions short-circuit here — they aren't messages.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // The same message delivered twice.
  //
  // Meta delivers webhooks at least once, and retries any it thinks we
  // did not take in time. Each copy was stored as a new message and
  // handed to flows and the assistant again: two rows in the Inbox, two
  // replies to the customer, two charges for the model. Checked before
  // anything is downloaded or answered. The in-process set covers two
  // copies arriving together, before either row exists.
  if (message.id) {
    if (recentInboundIds.has(message.id)) return
    rememberInboundId(message.id)
    const already = await prisma.message.findFirst({
      where: { conversation_id: conversation.id, message_id: message.id },
      select: { id: true },
    })
    if (already) return
  }

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, mediaFilename, interactiveReplyId, flowReply } =
    await parseMessageContent(message, accessToken)

  // Set when this message is a voice note, so flow dispatch can be held
  // back until its transcript exists rather than running against an
  // empty string. See the dispatch block at the end of this function.
  let pendingVoice: { messageId: string; mediaId: string } | null = null
  let pendingImage: {
    messageId: string
    mediaId: string
    caption: string | null
    source: 'image' | 'file'
    filename: string | null
  } | null = null
  /** This message's own row, once stored — so an answer can tell itself
   *  apart from anything the customer said before it. */
  let savedMessageId: string | null = null

  // Resolve swipe-reply context if present.
  let replyToInternalId: string | null = null
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // The messages.content_type CHECK constraint allows:
  //   text, image, document, audio, video, location, template, interactive,
  //   address, contacts
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive', 'address', 'contacts', 'order',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'       // stickers are images
      : message.type === 'button'
        ? 'interactive' // template quick-reply tap → show as interactive/button reply
        : 'text'        // reaction, unknown → text fallback

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate.
  // Any one earlier message answers it: counting them all read every
  // message of a long chat on every inbound message.
  const priorCustomerMsg = await prisma.message.findFirst({
    where: {
      conversation_id: conversation.id,
      sender_type: 'customer',
    },
    select: { id: true },
  })
  const isFirstInboundMessage = !priorCustomerMsg

  // Click-to-WhatsApp ad attribution — Meta attaches this ONLY to the
  // referral object of the customer's first message in the thread, so
  // this is the one and only place it can ever be captured. Stored once,
  // read later (Meta Ads Conversions API) whenever this conversation
  // produces a real outcome — never overwritten by a later message.
  // Also grants Meta's separate 72-hour Free Entry Point window from this
  // first reply — see fep_expires_at on Conversation.
  if (isFirstInboundMessage && message.referral?.ctwa_clid && !conversation.ctwa_clid) {
    try {
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          ctwa_clid: message.referral.ctwa_clid,
          ctwa_ad_headline: message.referral.headline ?? null,
          ctwa_source_id: message.referral.source_id ?? null,
          fep_expires_at: new Date(Date.now() + 72 * 3600 * 1000),
        },
      })
    } catch (err) {
      console.error('[webhook] failed to store ctwa_clid (non-fatal):', err)
    }
  }

  // Which ad brought them in, on any message that carries a referral —
  // also a Status ad without ctwa_clid, and a returning customer clicking
  // a new ad in an old chat (src/lib/ads/attribution.ts). Never throws.
  const adReferral = referralFromWhatsApp(message.referral)
  if (adReferral && message.id) {
    const sentAt = Number(message.timestamp) * 1000
    await recordAdTouch({
      accountId,
      channel: 'whatsapp',
      externalId: message.id,
      referral: adReferral,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      at: Number.isFinite(sentAt) && sentAt > 0 ? new Date(sentAt) : undefined,
    })
  }

  try {
    const savedMsg = await prisma.message.create({
      data: {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: contentText,
        media_url: mediaUrl,
        media_mime_type: mediaType,
        media_filename: mediaFilename,
        message_id: message.id,
        status: 'delivered',
        created_at: new Date(parseInt(message.timestamp) * 1000),
        reply_to_message_id: replyToInternalId,
        interactive_reply_id: interactiveReplyId,
      },
    })
    emitToAccount(accountId, 'message', { eventType: 'INSERT', new: savedMsg, old: {} })
    savedMessageId = savedMsg.id


    // A voice note's transcription is started below rather than here,
    // because the flow dispatch has to wait for its result. See the
    // `pendingVoice` handling further down.
    if (message.type === 'audio' && message.audio?.id) {
      pendingVoice = { messageId: savedMsg.id, mediaId: message.audio.id }
    }
    // An image or a file is read below, before dispatch, when the account
    // reads that kind — the same reason as a voice note: the assistant
    // needs what it says. Stickers are not read. A photo sent as a file
    // is still a photo, and is read under the images switch.
    if (message.type === 'image' && message.image?.id) {
      pendingImage = {
        messageId: savedMsg.id,
        mediaId: message.image.id,
        caption: message.image.caption?.trim() || null,
        source: 'image',
        filename: null,
      }
    }
    if (message.type === 'document' && message.document?.id) {
      pendingImage = {
        messageId: savedMsg.id,
        mediaId: message.document.id,
        caption: message.document.caption?.trim() || null,
        source: isImageType(message.document.mime_type) ? 'image' : 'file',
        filename: message.document.filename?.trim() || null,
      }
    }

    // Best-effort, fire-and-forget — same idiom as the transcription call
    // above. A customer's cart lives entirely in their own WhatsApp app;
    // this `order` message is the only signal this app ever sees of it.
    if (message.type === 'order' && message.order) {
      void processInboundOrder({
        accountId,
        waMessageId: message.id,
        messageId: savedMsg.id,
        contactId: contactRecord.id,
        conversationId: conversation.id,
        order: message.order,
      }).catch((err) => console.error('[order-processing]', err))
    }
  } catch (err) {
    console.error('Error inserting message:', err)
    return
  }

  // Comment → WhatsApp bridge: a one-time code from an Instagram/Facebook
  // private reply joins that person's social contact with this one. Only text
  // that carries the code pattern; a failure never blocks the message.
  if (message.type === 'text' && /WA-[A-Z2-9]{6}/i.test(message.text?.body ?? '')) {
    try {
      const { consumeBridgeCode } = await import('@/lib/meta/wa-bridge')
      await consumeBridgeCode(accountId, contactRecord.id, message.text?.body ?? '')
    } catch (err) {
      console.warn('[webhook] wa-bridge skipped:', err instanceof Error ? err.message : err)
    }
  }

  // ── Does a reopened thread keep its owner? ────────────────────────
  //
  // Claiming a lead assigns the conversation to the claimer, and the
  // assistant stays out of an assigned thread. Nothing ever undid that:
  // closing the lead did not, closing the conversation did not, and the
  // customer coming back months later did not either. So an agent who
  // handled someone once held their thread for good — and if they moved
  // on or stopped watching the Inbox, the next message from that
  // customer reached nobody. The assistant silent because the thread was
  // owned, the owner not looking, the lead long since closed and off
  // every list.
  //
  // The fix is not to release every reopened thread. Zendesk's routing
  // "doesn't assign reopened tickets to agents with Online status" and
  // decides on the current assignee's status instead, and that is the
  // right shape: an agent who is here keeps their customer, because
  // continuity is most of what a returning customer came back for. Only
  // an owner who has actually gone loses the thread.
  //
  // Presence comes from src/lib/agents/presence.ts — measured from the
  // heartbeat, not from a status anybody has to remember to set.
  let releaseOwner = false
  if (conversation.status === 'closed' && conversation.assigned_agent_id) {
    const owner = await prisma.user
      .findUnique({
        where: { id: conversation.assigned_agent_id },
        select: { last_seen_at: true, went_offline_at: true },
      })
      .catch(() => null)
    // A lookup that failed is not evidence they left. Keeping the
    // thread where it is leaves a person to notice; moving it on a
    // database hiccup takes work off somebody for no reason.
    releaseOwner = owner ? shouldReleaseOnReturn(owner) : false
  }

  // Update conversation
  try {
    const updatedConv = await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        last_message_text: contentText || `[${message.type}]`,
        last_message_at: new Date(),
        unread_count: (conversation.unread_count || 0) + 1,
        // A customer writing again reopens a closed thread.
        //
        // Only 'closed' — never 'pending'. Pending means somebody here
        // still owes them an answer, and flipping it back to Open would
        // quietly take it off whatever list that person is working
        // from. This exists because the idle-close sweep can file a
        // conversation the customer then returns to, and an Inbox
        // showing Closed above a live exchange is simply wrong.
        //
        // Reopening may also hand the thread back — see below, which
        // has to run first because it depends on who owns it.
        ...(conversation.status === 'closed' ? { status: 'open' } : {}),
        ...(releaseOwner ? { assigned_agent_id: null } : {}),
      },
    })
    emitToAccount(accountId, 'conversation', { eventType: 'UPDATE', new: updatedConv, old: {} })

    // ── The lead's own clock ─────────────────────────────────────────
    //
    // A second timestamp, because the one above cannot answer the
    // question a score needs answering. `updated_at` on a lead moves
    // whenever anybody here touches it — a call logged, a note, a
    // status change — so an agent working a lead daily keeps it looking
    // fresh while the customer says nothing and the interest cools.
    //
    // This moves only when the customer writes. See
    // src/lib/leads/score-decay.ts, which fades a score set weeks ago
    // rather than letting the Hot list fill with leads that were once
    // hot.
    //
    // Open leads only: a closed one is finished, and moving its clock
    // would make a settled record look live. Not awaited and swallowed
    // — nothing downstream depends on it, and the worst case of losing
    // one is a score that fades a little late.
    // A customer writing again is also a moment to notice that an offer
    // has run out. One of the three places this happens — see
    // src/lib/agents/advance-offers.ts for why there are three.
    void import('@/lib/agents/advance-offers')
      .then((m) => m.advanceStaleOffers(accountId))
      .catch(() => {})

    if (conversation.contact_id) {
      void prisma.lead
        .updateMany({
          where: {
            account_id: accountId,
            contact_id: conversation.contact_id,
            status: { not: 'closed' },
          },
          data: { last_customer_at: new Date() },
        })
        .catch(() => {})
    }

    if (releaseOwner) {
      await prisma.message
        .create({
          data: {
            conversation_id: conversation.id,
            sender_type: 'system',
            content_type: 'text',
            content_text:
              'Returned to the team — this chat was closed, the customer has written again, and the agent who had it is offline. Claim it to take it back.',
            status: 'sent',
          },
        })
        .catch(() => {})
    }
  } catch (err) {
    console.error('Error updating conversation:', err)
  }

  // If this contact was a recent broadcast recipient, flag the reply.
  // A reply to a broadcast, if it came within the reply window.
  await attributeBroadcastReply(accountId, contactRecord.id)

  // A message that is only STOP / START (several languages) changes
  // whether this person gets campaigns, is answered once to confirm, and
  // goes no further — no bot or AI reply to the word "stop".
  const consentText = message.type === 'text' ? message.text?.body ?? '' : ''
  const consent = optOutIntent(consentText)
  if (consent) {
    const settings = await getBroadcastSettings(accountId)
    if (settings.stop_keywords_enabled) {
      try {
        await setMarketingConsent({ accountId, contactId: contactRecord.id, intent: consent, source: 'stop_keyword' })
        const { engineSendText } = await import('@/lib/automations/meta-send')
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          text: CONSENT_REPLY[consent],
        })
      } catch (err) {
        console.error('[opt-out] STOP/START handling failed:', err instanceof Error ? err.message : err)
      }
      return
    }
  }

  // ============================================================
  // Auto lead creation — if enabled, create a lead for brand-new
  // contacts on their very first message so agents can pick them
  // up from the New Leads pool.
  // ============================================================
  if (contactOutcome.wasCreated) {
    await autoCreateLead({
      accountId,
      userId: configOwnerUserId,
      contactId: contactRecord.id,
      title: contactName || senderPhone,
      source: 'whatsapp',
    })
  }

  // ============================================================
  // Contact name capture flow — runs before chatbot/automations.
  // If a new contact is in the middle of the name verification
  // dialog, we handle their reply here and skip the normal engines.
  // ============================================================
  const inboundText = contentText ?? message.text?.body ?? ''
  const captureHandled = await handleContactCapture({
    accountId,
    conversation: conversation as ConvWithCapture,
    contactId: contactRecord.id,
    waProfileName: contactName,
    inboundText,
    wasCreated: contactOutcome.wasCreated,
    phoneNumberId,
    accessToken,
    senderPhone,
  })
  if (captureHandled) return

  // ============================================================
  // Flow runner dispatch.
  //
  // Everything the dispatch needs is closed over here so it can run
  // either immediately (the normal case) or after transcription
  // finishes (a voice note). The behaviour is identical apart from
  // where the text comes from.
  // ============================================================
  const dispatchAndRunAutomations = async (
    overrideText?: string,
    wasVoice = false,
    /** What was read from an image this message carried, when it was read. */
    image?: InboundImageReading & { messageId: string; confirm: boolean },
  ) => {
    // Nothing acts on a blocked contact.
    //
    // The message itself is already stored and still shows in the
    // thread, deliberately — a block that hides the evidence is one
    // nobody can review. What stops here is everything that responds:
    // the chatbot, automations, the assistant, notifications.
    const block = await isContactBlocked(contactRecord.id).catch(() => ({ blocked: false as const }))
    if (block.blocked) {
      console.log(
        `[spam] ignored a message from a blocked contact ${contactRecord.id}` +
          (block.reason ? ` (${block.source ?? 'blocked'}: ${block.reason})` : ''),
      )
      return
    }

    // Counted after storing, so the message that trips the rule is part
    // of the evidence an agent sees. Blocking here stops this message
    // too, which is the point — a flood is still arriving.
    if (
      await checkForFlood({ contactId: contactRecord.id, conversationId: conversation.id }).catch(
        () => false,
      )
    ) {
      return
    }

    const text = overrideText ?? contentText ?? message.text?.body ?? ''

    // A tapped survey button is claimed here, before anything else looks
    // at it. To the chatbot it would be a reply matching none of the
    // current node's options, and it would answer a rating by re-sending
    // a menu — which is both useless and the exact behaviour that teaches
    // people to ignore surveys.
    if (interactiveReplyId && isCsatReply(interactiveReplyId)) {
      const recorded = await recordFeedback({
        accountId,
        conversationId: conversation.id,
        replyId: interactiveReplyId,
      }).catch(() => false)
      if (recorded) {
        console.log(`[csat] rating recorded on conversation ${conversation.id}`)
        return
      }
      // Falls through when it could not be stored, so the message still
      // reaches the inbox rather than vanishing.
    }

    // ── They chose a time to be called back ────────────────────────
    //
    // Handled before the chatbot, for the same reason a survey rating
    // is: to a flow this is a reply matching none of the current node's
    // options, so it would answer "Tomorrow 10:00 AM" by re-sending a
    // menu. That is both useless and exactly the behaviour that teaches
    // people their taps are not being read.
    if (interactiveReplyId?.startsWith('cb_')) {
      const { recordCallbackChoice } = await import('@/lib/agents/ask-callback')
      const recorded = await recordCallbackChoice({
        accountId,
        conversationId: conversation.id,
        buttonId: interactiveReplyId,
      }).catch(() => false)
      if (recorded) return
      // Falls through when the slot no longer exists — an hour-old
      // button, say. The message still reaches the inbox, where a
      // person can see what they asked for.
    }

    // ── They answered "shall I connect you to our team?" ───────────
    //
    // lib/ai/handover-consent.ts. Handled before the chatbot, like a
    // callback choice. A typed yes or no counts only while that question
    // is actually waiting — answerConsent checks, and returns false for
    // an ordinary "ok" in an ordinary conversation.
    {
      const { answerConsent, consentFromText, parseConsentButton } = await import('@/lib/ai/handover-consent')
      const answer = interactiveReplyId ? parseConsentButton(interactiveReplyId) : consentFromText(text)
      if (answer) {
        const handled = await answerConsent({ accountId, conversationId: conversation.id, answer }).catch((err) => {
          console.error('[handover] answer failed:', err instanceof Error ? err.message : err)
          return false
        })
        if (handled) return
      }
    }

    // ── A registration from their photo is under way ───────────────
    //
    // lib/ai/registration-draft.ts. A tapped month, option or Yes / No,
    // or a typed detail it asked for. Anything else — a question — is
    // not taken, and goes on to be answered as usual while it waits. A
    // photo or file is never an answer here — its caption ("this is the
    // back side") is not the detail that was asked for; a second photo is
    // read and added to the registration on the image path instead.
    if (message.type !== 'image' && message.type !== 'document') {
      const { handleRegistrationReply } = await import('@/lib/ai/registration-draft')
      const handled = await handleRegistrationReply({
        accountId,
        userId: configOwnerUserId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        text,
        interactiveReplyId,
      }).catch((err) => {
        console.error('[registration-draft] reply failed:', err instanceof Error ? err.message : err)
        return false
      })
      if (handled) return
    }

    // ── They answered "is this what your image shows?" ─────────────
    //
    // lib/ai/image-confirm.ts. Same footing as the handover question: a
    // tap, or a whole-message yes or no while that question is waiting.
    // answerImageConfirmation returns false when nothing is waiting, and
    // the message is then handled as any other.
    {
      const { answerImageConfirmation, parseImageButton, imageAnswerFromText } = await import('@/lib/ai/image-confirm')
      const tapped = interactiveReplyId ? parseImageButton(interactiveReplyId) : null
      const answer = interactiveReplyId ? tapped?.answer ?? null : imageAnswerFromText(text)
      if (answer) {
        const handled = await answerImageConfirmation({
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          answer,
          askedAt: tapped?.askedAt,
          currentMessageId: savedMessageId ?? undefined,
          providerMessageId: message.id,
        }).catch((err) => {
          console.error('[image-confirm] answer failed:', err instanceof Error ? err.message : err)
          return false
        })
        if (handled) return
      }
    }

    const flowResult = await dispatchInboundToFlows({
      accountId,
      userId: configOwnerUserId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      channel: 'whatsapp',
      message:
        flowReply
          ? {
              kind: 'flow_reply',
              flow_token: flowReply.token,
              response: flowReply.response,
              meta_message_id: message.id,
              source_message_id: replyToInternalId,
            }
          : interactiveReplyId
          ? {
              kind: 'interactive_reply',
              reply_id: interactiveReplyId,
              reply_title: contentText ?? '',
              meta_message_id: message.id,
            }
          : {
              kind: 'text',
              text,
              meta_message_id: message.id,
              was_voice: wasVoice,
            },
      isFirstInboundMessage,
    })

    const automationTriggers: (
      | 'new_contact_created'
      | 'first_inbound_message'
      | 'new_message_received'
      | 'keyword_match'
    )[] = []
    if (!flowResult.consumed) {
      automationTriggers.push('new_message_received', 'keyword_match')
    }
    if (contactOutcome.wasCreated) {
      automationTriggers.unshift('new_contact_created')
      // Somebody nobody has seen before just started a conversation.
      //
      // Fire-and-forget on purpose: the contact exists and the message
      // is stored, which is the part that matters. An alert that cannot
      // be delivered is a log line, never a reason to fail the webhook —
      // Meta retries a non-200 and would deliver the same message again.
      void sendNewContactAlert({
        accountId,
        contact: { name: contactRecord.name, phone: contactRecord.phone },
        firstMessage: contentText ?? message.text?.body ?? '',
        channel: 'whatsapp',
        conversationId: conversation.id,
      })
    }
    if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')

    // Awaited now, where they used to be fire-and-forget, because the AI
    // fallback below has to know whether anything matched. Replying on
    // top of an automation that already answered would send the customer
    // two messages.
    let automationsMatched = 0
    for (const triggerType of automationTriggers) {
      try {
        const result = await runAutomationsForTrigger({
          accountId,
          triggerType,
          contactId: contactRecord.id,
          context: {
            // Automations keyed on message text need the transcript too —
            // a keyword trigger that works when typed should also work
            // when spoken.
            message_text: overrideText ?? inboundText,
            conversation_id: conversation.id,
          },
        })
        automationsMatched += result.matched
      } catch (err) {
        console.error('[automations] dispatch failed:', err)
      }
    }

    // Nothing claimed this message.
    //
    // Until now that meant it simply waited in the inbox: a keyword list
    // only covers the phrasings somebody thought of, and customers ask
    // in their own words. The assistant answers instead — the same
    // pipeline the ai_reply node runs, with the same guardrails — but
    // only when no flow and no automation wanted it, and only for
    // accounts that have switched it on.
    //
    // Detached deliberately. The webhook must ack fast, and a reply that
    // involves retrieval and a model call is not fast. Failures are
    // logged rather than surfaced: a customer who gets no auto-reply is
    // exactly where they were before this existed.
    if (!flowResult.consumed && automationsMatched === 0) {
      // An image that was read is answered from its reading — and, unless
      // the account turned confirming off, only after asking the customer
      // whether it was read right. An unreadable one always gets the
      // request for a clearer photo rather than an answer to nothing.
      const replyText = image
        ? assistantMessageForImage({
            reading: image.stored,
            caption: contentText,
            confirmed: false,
            source: image.source,
            filename: image.filename,
          })
        : (overrideText ?? contentText ?? message.text?.body ?? '')
      if (replyText.trim()) {
        void autoReplyToMessage({
          ...(image
            ? {
                image: {
                  confirmed: false,
                  languageSample: image.languageSample,
                  // Somebody's details for one of the account's forms:
                  // registered from them, with one summary to confirm.
                  registration: image.reading.registration
                    ? { extract: image.reading.registration, sourceMessageId: image.messageId }
                    : undefined,
                  ask:
                    image.confirm || image.reading.unreadable
                      ? {
                          imageMessageId: image.messageId,
                          question: image.reading.confirmQuestion,
                          unreadable: image.reading.unreadable,
                        }
                      : undefined,
                },
              }
            : {}),
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          message: replyText,
          channel: 'whatsapp',
          wasVoice,
          // Lets the assistant mark this message read and show a typing
          // bubble while it works, instead of leaving the customer
          // looking at an unread message for several seconds.
          providerMessageId: message.id,
          // A form no chatbot step confirmed: the assistant confirms it.
          formSubmission: Boolean(flowReply),
        })
          // Logged whatever the outcome, not only on a thrown error.
          // Every "skipped_*" reason used to be discarded here, so a
          // thread where nothing replied looked the same whether the
          // feature was off, the conversation was marked Pending, the
          // turn limit had run out, or the channel was not enabled —
          // and the only way to tell them apart was reading the
          // database. A customer waiting for an answer that is never
          // coming is worth one log line.
          .then((outcome) => {
            if (outcome === 'replied' || outcome === 'handed_off' || outcome === 'asked_to_confirm') {
              console.log(`[ai-auto-reply] ${outcome} on ${conversation.id}`)
            } else {
              console.warn(
                `[ai-auto-reply] no reply sent on ${conversation.id}: ${outcome}${AUTO_REPLY_HINTS[outcome] ?? ''}`,
              )
            }
          })
          .catch((err) => console.error('[ai-auto-reply] failed:', err))
      }
    }
  }

  if (pendingVoice) {
    // A voice note carries no text at this point — content_text is
    // "[audio]" — so dispatching now would hand the assistant an empty
    // message and it would reply to nothing. That was the behaviour
    // until this change, and it made voice notes look like a model
    // failure when they were a sequencing one.
    //
    // Detached deliberately: the webhook still acks immediately, which
    // is what Meta requires. The customer waits a second or two longer
    // for a reply to a voice note than to a text, which is the correct
    // trade.
    const voice = pendingVoice
    void (async () => {
      try {
        const transcript = await transcribeInboundAudio({
          accountId,
          messageId: voice.messageId,
          mediaId: voice.mediaId,
          accessToken,
        })
        // No transcript means no provider key, or the audio failed to
        // download. Dispatching an empty string would restart the exact
        // bug this exists to fix, so the message is simply left in the
        // inbox for a human — which is what already happens for any
        // other media type.
        if (transcript?.trim()) await dispatchAndRunAutomations(transcript, true)
      } catch (err) {
        console.error('[voice-dispatch] failed:', err instanceof Error ? err.message : err)
      }
    })()
    return
  }

  if (pendingImage) {
    const settings = await imageSettingsFor(accountId).catch(() => null)
    // Each kind has its own switch. Five per conversation per ten minutes
    // are read; past that (an album, a flood) they wait in the Inbox as
    // they always did. Each read is a model call the account pays for.
    const switchedOn = pendingImage.source === 'file' ? settings?.read_files === true : settings?.read_images === true
    const allowed =
      switchedOn && checkRateLimit(`image-read:${conversation.id}`, { limit: 5, windowMs: 10 * 60_000 }).success
    if (allowed) {
      const img = pendingImage
      // Detached like a voice note: the webhook still acks at once, and
      // the reading — a few seconds — happens before the dispatch that
      // needs it.
      void (async () => {
        try {
          const read = await readInboundImage({
            accountId,
            messageId: img.messageId,
            mediaId: img.mediaId,
            accessToken,
            caption: img.caption,
            conversationId: conversation.id,
            source: img.source,
            filename: img.filename,
          })
          // Not read (no Gemini key, an odd format): handled exactly as
          // an image always was.
          await dispatchAndRunAutomations(
            undefined,
            false,
            read ? { ...read, messageId: img.messageId, confirm: settings!.confirm } : undefined,
          )
        } catch (err) {
          console.error('[image-dispatch] failed:', err instanceof Error ? err.message : err)
        }
      })()
      return
    }
  }

  await dispatchAndRunAutomations()
}

async function parseMessageContent(
  message: WhatsAppMessage,
  // accessToken is kept in the signature for future use (e.g. eager download)
  // but the media proxy fetches it on demand, so we don't need it here.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _accessToken: string
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /** Document's original filename — kept separate from contentText, which
   *  prefers the customer's caption when one is given. Null for every
   *  other message type; only WhatsApp documents carry a real filename. */
  mediaFilename: string | null
  interactiveReplyId: string | null
  /** Present only for a completed WhatsApp Flow submission (nfm_reply). */
  flowReply: { token: string; response: Record<string, unknown> } | null
}> {
  // Return a proxy URL without calling Meta at webhook time.
  // The /api/whatsapp/media/[mediaId] route fetches the real download URL
  // on demand, which avoids storing stale CDN URLs and eliminates this
  // as a failure point when processing the inbound webhook.
  const proxyUrl = (mediaId: string) => `/api/whatsapp/media/${mediaId}`

  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    mediaFilename: null,
    interactiveReplyId: null,
    flowReply: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await proxyUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await proxyUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await proxyUrl(message.document.id),
          mediaType: message.document.mime_type,
          mediaFilename: message.document.filename || null,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await proxyUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await proxyUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      const nfm = message.interactive?.nfm_reply
      if (nfm?.response_json) {
        try {
          const parsed = JSON.parse(nfm.response_json) as Record<string, unknown>
          const { flow_token, ...response } = parsed
          if (typeof flow_token === 'string' && flow_token) {
            return {
              ...empty,
              // What they entered, so the Inbox and the assistant can
              // both read it. See describeFlowSubmission.
              contentText: describeFlowSubmission(response) ?? 'Flow submitted',
              flowReply: { token: flow_token, response },
            }
          }
        } catch (err) {
          console.warn('[webhook] failed to parse nfm_reply.response_json:', err instanceof Error ? err.message : err)
        }
        return { ...empty, contentText: 'Flow submitted' }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    // Customer tapped a quick-reply button on a template message.
    // Meta sends type:"button" with { button: { text, payload } }.
    case 'button': {
      const btn = message.button
      if (btn?.text) {
        return {
          ...empty,
          contentText: btn.text,
          interactiveReplyId: btn.payload || null,
        }
      }
      return { ...empty, contentText: '[Button reply]' }
    }

    case 'address':
      if (message.address) {
        const addr = message.address
        // No structured lat/lng-style columns exist for this type (same
        // as location above) — flatten into a readable multi-line summary.
        const lines = [
          addr.name,
          [addr.house_number, addr.floor_number, addr.tower_number, addr.building_name]
            .filter(Boolean)
            .join(' '),
          addr.street,
          addr.landmark_area,
          [addr.city, addr.state, addr.zip_code].filter(Boolean).join(', '),
          addr.country,
          addr.phone_number,
        ].filter(Boolean)
        return { ...empty, contentText: lines.length ? lines.join('\n') : '[Address shared]' }
      }
      return { ...empty, contentText: '[Address shared]' }

    case 'contacts':
      if (message.contacts?.length) {
        const summary = message.contacts
          .map((c) => {
            const phone = c.phones?.[0]?.phone
            const email = c.emails?.[0]?.email
            return [c.name.formatted_name, phone, email].filter(Boolean).join(' — ')
          })
          .join('\n')
        return { ...empty, contentText: summary || '[Contact shared]' }
      }
      return { ...empty, contentText: '[Contact shared]' }

    case 'order': {
      const items = message.order?.product_items ?? []
      const count = items.reduce((sum, it) => sum + (parseInt(it.quantity, 10) || 0), 0)
      // Full item detail lands in Message.order_snapshot (set post-hoc by
      // processInboundOrder) — this is just the conversation-list/preview
      // summary text, same role as every other summarized message type here.
      return { ...empty, contentText: `🛒 Order: ${count} item${count === 1 ? '' : 's'}` }
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      }
  }
}

// ============================================================
// Contact name capture flow
// ============================================================

type ConvWithCapture = {
  id: string
  capture_state: string | null
  capture_wa_name: string | null
  [key: string]: unknown
}

/**
 * Send a text message via WhatsApp and persist it as a bot message
 * in the conversation so the inbox reflects the full dialog.
 */
async function sendCaptureMessage(
  text: string,
  conversationId: string,
  senderPhone: string,
  phoneNumberId: string,
  accessToken: string
) {
  let waMessageId: string | undefined
  try {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api')
    const result = await sendTextMessage({ phoneNumberId, accessToken, to: senderPhone, text })
    waMessageId = result.messageId
  } catch (err) {
    console.error('[capture] sendTextMessage failed:', err instanceof Error ? err.message : err)
  }
  await prisma.message.create({
    data: {
      conversation_id: conversationId,
      sender_type: 'bot',
      content_type: 'text',
      content_text: text,
      message_id: waMessageId ?? null,
      status: 'sent',
    },
  }).catch((e: unknown) =>
    console.error('[capture] persist bot msg failed:', e instanceof Error ? e.message : e)
  )
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { last_message_text: text, last_message_at: new Date() },
  }).catch((e: unknown) =>
    console.error('[capture] update conv failed:', e instanceof Error ? e.message : e)
  )
}

async function loadCaptureConfig(accountId: string) {
  const DEFAULT_CONFIRM =
    "Hi {{name}}! Is that your real name? Please reply *Yes* to confirm or *No* to enter a different name."
  const DEFAULT_ASK_NAME =
    "No problem! Please type your correct full name and I'll save it for you."
  const cfg = await prisma.contactCaptureConfig
    .findUnique({ where: { account_id: accountId } })
    .catch(() => null)
  return {
    enabled: cfg?.enabled ?? false,
    confirm_message: cfg?.confirm_message || DEFAULT_CONFIRM,
    ask_name_message: cfg?.ask_name_message || DEFAULT_ASK_NAME,
  }
}

/**
 * Returns true if the message was consumed by the name capture dialog.
 * When true, the caller must skip the normal chatbot / automation engines.
 */
async function handleContactCapture({
  accountId,
  conversation,
  contactId,
  waProfileName,
  inboundText,
  wasCreated,
  phoneNumberId,
  accessToken,
  senderPhone,
}: {
  accountId: string
  conversation: ConvWithCapture
  contactId: string
  waProfileName: string
  inboundText: string
  wasCreated: boolean
  phoneNumberId: string
  accessToken: string
  senderPhone: string
}): Promise<boolean> {
  const { id: conversationId, capture_state, capture_wa_name } = conversation

  // If feature is now disabled but conversation is mid-flow, clear state and pass through.
  if (capture_state === 'awaiting_confirm' || capture_state === 'awaiting_name') {
    const cfg = await loadCaptureConfig(accountId)
    if (!cfg.enabled) {
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { capture_state: null, capture_wa_name: null },
      }).catch(() => {})
      return false
    }
  }

  // ── State: waiting for YES / NO confirmation ──────────────────
  if (capture_state === 'awaiting_confirm') {
    const reply = inboundText.trim().toLowerCase()
    const isYes = ['yes', 'y', 'yeah', 'yep', 'ok', 'okay', 'sure'].includes(reply)
    const isNo = ['no', 'n', 'nope', 'nah'].includes(reply)

    if (isYes) {
      // Name already saved from the WhatsApp profile — just clear the state.
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { capture_state: null, capture_wa_name: null },
      }).catch((e: unknown) =>
        console.error('[capture] clear confirm state failed:', e instanceof Error ? e.message : e)
      )
      return true
    }

    if (isNo) {
      const cfg = await loadCaptureConfig(accountId)
      await sendCaptureMessage(cfg.ask_name_message, conversationId, senderPhone, phoneNumberId, accessToken)
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { capture_state: 'awaiting_name' },
      }).catch((e: unknown) =>
        console.error('[capture] set awaiting_name state failed:', e instanceof Error ? e.message : e)
      )
      return true
    }

    // Unrecognised reply — resend the confirmation prompt.
    const cfg = await loadCaptureConfig(accountId)
    const nameForMsg = capture_wa_name || waProfileName
    const msg = cfg.confirm_message.replace(/\{\{name\}\}/gi, nameForMsg)
    await sendCaptureMessage(msg, conversationId, senderPhone, phoneNumberId, accessToken)
    return true
  }

  // ── State: waiting for the contact to type their correct name ─
  if (capture_state === 'awaiting_name') {
    const newName = inboundText.trim()
    let savedOk = false
    if (newName) {
      try {
        await prisma.contact.update({
          where: { id: contactId },
          data: { name: newName },
        })
        savedOk = true
      } catch (e: unknown) {
        console.error('[capture] name update failed:', e instanceof Error ? e.message : e)
      }
    }
    // Clear capture state regardless of whether the name save succeeded.
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { capture_state: null, capture_wa_name: null },
    }).catch((e: unknown) =>
      console.error('[capture] clear awaiting_name state failed:', e instanceof Error ? e.message : e)
    )
    // Send a confirmation so the contact knows their name was recorded.
    if (savedOk && newName) {
      await sendCaptureMessage(
        `Thank you! Your name has been saved as *${newName}*.`,
        conversationId,
        senderPhone,
        phoneNumberId,
        accessToken,
      )
    }
    return true
  }

  // ── No active capture state: start the flow for brand-new contacts ─
  if (!wasCreated) return false

  const cfg = await loadCaptureConfig(accountId)
  if (!cfg.enabled) return false

  // Skip if the WA profile name looks like a raw phone number (nothing to confirm).
  const nameToShow =
    waProfileName && !/^\+?\d[\d\s\-().]+$/.test(waProfileName.trim())
      ? waProfileName.trim()
      : null
  if (!nameToShow) return false

  const msg = cfg.confirm_message.replace(/\{\{name\}\}/gi, nameToShow)
  await sendCaptureMessage(msg, conversationId, senderPhone, phoneNumberId, accessToken)
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { capture_state: 'awaiting_confirm', capture_wa_name: nameToShow },
  }).catch((e: unknown) =>
    console.error('[capture] set awaiting_confirm state failed:', e instanceof Error ? e.message : e)
  )
  return true
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone.
  const existingContact = await findExistingContact(
    accountId,
    phone,
  )

  if (existingContact) {
    // Only update the contact name with the WA profile name when the existing
    // name is unset or looks like a raw phone number. Once a real name has been
    // saved (e.g. via the contact-capture flow), we must not overwrite it with
    // whatever the WA profile header happens to say.
    const existingLooksLikePhone =
      !existingContact.name || /^[\+\d\s\-(). ]+$/.test(existingContact.name.trim())
    if (name && name !== existingContact.name && existingLooksLikePhone) {
      await prisma.contact.update({
        where: { id: existingContact.id },
        data: { name },
      }).catch((err: unknown) => {
        console.warn('[webhook] contact name update failed:', err instanceof Error ? err.message : err)
      })
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact.
  try {
    const newContact = await prisma.contact.create({
      data: {
        account_id: accountId,
        user_id: configOwnerUserId,
        phone,
        phone_normalized: phone.replace(/\D/g, ''),
        name: name || phone,
        // An inbound WhatsApp message is itself an opt-in signal per
        // WhatsApp's own policy.
        opt_in_status: 'opted_in',
        opt_in_source: 'whatsapp_inbound',
        opt_in_at: new Date(),
      },
    })
    return { contact: newContact, wasCreated: true }
  } catch (err: unknown) {
    // Lost a race: a concurrent inbound delivery created this contact
    // between our lookup and insert. Re-resolve the existing row.
    if (isUniqueViolation(err)) {
      const raced = await findExistingContact(accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', err)
    return null
  }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  // Which connected WhatsApp number this message arrived on (Finding
  // #14) — part of the lookup/create key so a contact messaging two
  // different business numbers on the same account gets two separate
  // conversations instead of collapsing into one.
  whatsappConfigId: string,
) {
  // Scoped by channel too — a contact_id shared across channels (e.g. after
  // manual merge, or a rare cross-channel identity collision) must never
  // reuse another channel's conversation row. Matches Facebook's
  // findOrCreateFbConversation, which already does this correctly.
  const existing = await prisma.conversation.findFirst({
    where: { account_id: accountId, contact_id: contactId, channel: 'whatsapp', whatsapp_config_id: whatsappConfigId },
  })

  if (existing) {
    return existing
  }

  // Create new conversation.
  try {
    const created = await prisma.conversation.create({
      data: {
        account_id: accountId,
        user_id: configOwnerUserId,
        contact_id: contactId,
        channel: 'whatsapp',
        whatsapp_config_id: whatsappConfigId,
      },
    })
    // A number with its own team: the new chat goes to the next person in
    // turn (number-settings.ts; only when nobody is assigned).
    void assignByNumber(accountId, whatsappConfigId, created.id)
    return created
  } catch (err) {
    // Lost a race: a concurrent inbound delivery created this conversation
    // between our findFirst and our insert (now backstopped by a real DB
    // unique constraint, migration 066 — this catch is what turns that
    // constraint violation into "just use the other one" instead of a
    // dropped message). Same pattern as findOrCreateContact above.
    if (isUniqueViolation(err)) {
      const raced = await prisma.conversation.findFirst({
        where: { account_id: accountId, contact_id: contactId, channel: 'whatsapp', whatsapp_config_id: whatsappConfigId },
      })
      if (raced) return raced
    }
    console.error('Error creating conversation:', err)
    return null
  }
}

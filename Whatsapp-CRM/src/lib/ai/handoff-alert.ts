/**
 * Telling a person, on WhatsApp, when the assistant gives up.
 *
 * A handover writes a note onto the conversation. That note is exactly
 * right for whoever opens the conversation, and reaches nobody who
 * doesn't. For a business whose staff live in WhatsApp rather than in a
 * CRM tab, a lead the assistant could not close sits in Pending until
 * somebody happens to look — which is often the next morning, by which
 * point the customer has asked somebody else.
 *
 * The delivery itself lives in `@/lib/whatsapp/staff-alert`, shared with
 * the new-contact alert. What stays here is the part specific to a
 * handover: which reasons are worth interrupting somebody for, and what
 * the message says.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { sendStaffAlert, cleanNumbers, templateSafe, alertExtras } from '@/lib/whatsapp/staff-alert'
import { mappingFor } from '@/lib/whatsapp/alert-fields'
import { formatAlert } from '@/lib/alerts/format'
import { appLink, handoverAlert } from '@/lib/alerts/staff-alerts'
import { sendTelegramStaffAlert } from './staff-telegram'
import { telegramAlertsOn } from './telegram-alert-setting'

export interface HandoffAlertInput {
  accountId: string
  conversationId: string
  /** Why the assistant stopped — the same key the handoff note uses. */
  reason: string
  customerMessage: string
  contact: { name: string | null; phone: string } | null
}

export interface HandoffAlertResult {
  sent: number
  failed: Array<{ to: string; error: string }>
  skipped: 'disabled' | 'no_numbers' | 'reason_filtered' | 'already_alerted' | null
  /** Admins told on Telegram (free, no 24-hour window). */
  telegram?: number
}

/** Why the assistant stopped, in plain words, for the alert text. */
const REASON_TEXT: Record<string, string> = {
  low_confidence: 'AI was not sure of the answer',
  unsupported_details: 'AI could not confirm the details from your information',
  model_requested: 'AI asked for a person',
  assistant_requested: 'AI asked for a person',
  safety: 'a topic set to go to a person',
  turn_limit: 'AI replied many times without solving it',
  generation_failed: 'AI could not write a reply',
  ai_budget_used_up: "this month's AI budget is used up",
  customer_requested: 'the customer asked for a person',
  registration: 'a registration could not be finished',
  escalation_topic: 'a topic set to go to a person',
  asked_for_person: 'the customer asked for a person',
  flow_step: 'a chatbot step handed it to a person',
  fallback_exhausted: 'the chatbot could not understand the customer',
  promised_contact: 'AI told the customer a colleague will contact them',
  callback_promised: 'customer is being offered a call back',
  emergency: 'possible medical emergency — the customer was given the emergency number',
  other: 'handed to a person',
}

/** "low_confidence" → "AI was not sure of the answer (low confidence)". Pure. */
export function reasonText(reason: string): string {
  const key = reason.replace(/_/g, ' ')
  return REASON_TEXT[reason] ? `${REASON_TEXT[reason]} (${key})` : key
}

/** One line saying what happened to an alert, for the log and the
 *  settings screen. Pure. */
export function describeOutcome(r: HandoffAlertResult): string {
  const tg = r.telegram ?? 0
  if (r.skipped === 'already_alerted') return 'Not sent again: the team was already alerted about this conversation.'
  if (r.skipped === 'reason_filtered') return 'Not sent: this reason is not on the alert list.'
  const parts: string[] = []
  if (r.sent > 0) parts.push(`sent to ${r.sent} on WhatsApp`)
  if (tg > 0) parts.push(`sent to ${tg} on Telegram`)
  const wa =
    r.skipped === 'disabled'
      ? 'WhatsApp alerts are off'
      : r.skipped === 'no_numbers'
        ? 'no WhatsApp alert numbers set'
        : r.failed.length > 0
          ? `WhatsApp failed: ${r.failed[0].error}`
          : null
  if (parts.length === 0) {
    return `Not sent: ${[wa, 'nobody reachable on Telegram'].filter(Boolean).join('; ')}.`.slice(0, 400)
  }
  return `${parts.join(', ')}${wa && r.failed.length > 0 ? `; ${wa}` : ''}.`.replace(/^./, (c) => c.toUpperCase()).slice(0, 400)
}

/** An exchange ends when a person on the team replies; failing that, a
 *  day (WhatsApp's own window). The same window the turn limit uses. */
const EXCHANGE_MS = 24 * 60 * 60 * 1000

/** Alerts being sent right now, so two handovers a moment apart (the reply
 *  and its follow-up) do not both get through before either is recorded. */
const inFlight = new Set<string>()

/** True when the team was already told about this conversation in this
 *  exchange. Tolerant: no table yet (migration 201) means "not told". */
async function alreadyAlerted(conversationId: string, now: Date, reason: string): Promise<boolean> {
  let since = new Date(now.getTime() - EXCHANGE_MS)
  try {
    const lastHuman = await prisma.message.findFirst({
      where: { conversation_id: conversationId, sender_type: 'agent' },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    })
    if (lastHuman && lastHuman.created_at > since) since = lastHuman.created_at
  } catch {
    /* no history: a day it is */
  }
  try {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>(
      // An emergency (S7) is not held back by an earlier ordinary alert — only by an earlier emergency one.
      reason === 'emergency'
        ? Prisma.sql`SELECT id FROM handoff_alerts WHERE conversation_id = ${conversationId}::uuid AND delivered > 0 AND created_at > ${since} AND reason = 'emergency' LIMIT 1`
        : Prisma.sql`SELECT id FROM handoff_alerts WHERE conversation_id = ${conversationId}::uuid AND delivered > 0 AND created_at > ${since} LIMIT 1`,
    )
    return rows.length > 0
  } catch {
    return false
  }
}

/** Keeps what happened, for the settings screen ("Last alert: …").
 *  Never throws. */
async function recordOutcome(input: HandoffAlertInput, r: HandoffAlertResult): Promise<void> {
  const outcome = describeOutcome(r)
  const delivered = r.sent + (r.telegram ?? 0)
  const log = delivered > 0 ? console.log : console.warn
  log(`[handoff-alert] ${input.conversationId} (${input.reason}): ${outcome}`)
  try {
    await prisma.$executeRaw(
      Prisma.sql`INSERT INTO handoff_alerts (account_id, conversation_id, reason, delivered, outcome)
                 VALUES (${input.accountId}::uuid, ${input.conversationId}::uuid, ${input.reason.slice(0, 60)}, ${delivered}, ${outcome})`,
    )
  } catch {
    /* table not created yet (migration 201): the log line above is the record */
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/**
 * Sends the alert, and reports honestly what happened to it.
 *
 * Never throws. This runs on the tail of a handover that has already
 * done the important thing — the conversation is flagged and the note is
 * written — and failing here must not undo that or take down the reply
 * path with it.
 */
export async function sendHandoffAlert(input: HandoffAlertInput): Promise<HandoffAlertResult> {
  const empty: HandoffAlertResult = { sent: 0, failed: [], skipped: null }
  // Once per conversation per exchange: a customer who keeps writing to a
  // stuck assistant must not page the team on every message.
  if (inFlight.has(input.conversationId)) return { ...empty, skipped: 'already_alerted' }
  inFlight.add(input.conversationId)
  try {
    if (await alreadyAlerted(input.conversationId, new Date(), input.reason)) {
      console.log(`[handoff-alert] ${input.conversationId} (${input.reason}): already alerted in this exchange.`)
      return { ...empty, skipped: 'already_alerted' }
    }
    const result = await deliver(input)
    await recordOutcome(input, result)
    return result
  } finally {
    inFlight.delete(input.conversationId)
  }
}

async function deliver(input: HandoffAlertInput): Promise<HandoffAlertResult> {
  const empty: HandoffAlertResult = { sent: 0, failed: [], skipped: null }
  try {
    const aiConfig = await prisma.aiConfig.findUnique({
      where: { account_id: input.accountId },
      select: {
        handoff_alert_enabled: true,
        handoff_alert_numbers: true,
        handoff_alert_template: true,
        handoff_alert_reasons: true,
        handoff_alert_params: true,
      },
    })
    // An empty list means every reason. Anything else is an opt-in, so a
    // business that only wants to hear about refusals is not woken by
    // every unanswered opening-hours question. Applies to both channels.
    const wanted = asStringArray(aiConfig?.handoff_alert_reasons)
    // A possible emergency is never filtered out (S7).
    const filtered = input.reason !== 'emergency' && wanted.length > 0 && !wanted.includes(input.reason)

    const who = input.contact?.name?.trim() || input.contact?.phone || 'a customer'
    const phone = input.contact?.phone ?? 'unknown'
    const quote = templateSafe(input.customerMessage)
    const reason = reasonText(input.reason)
    // The agent who owns this customer's lead always hears it, on their own Telegram and in their bell:
    // the owner's "which reasons" filter is about the owner list. Started on its own and not waited for,
    // so a slow or failing one can never hold up or break the owner-list alerts below.
    void import('@/lib/notifications/member-handoff')
      .then((m) => m.notifyLeadOwnerOfHandover({ accountId: input.accountId, conversationId: input.conversationId, who, reason, ownerListTelegram: !filtered }))
      .catch((err) => console.error('[handoff-alert] could not tell the lead owner:', err instanceof Error ? err.message : err))
    if (filtered) return { ...empty, skipped: 'reason_filtered' }
    const chatUrl = appLink(`/inbox?c=${encodeURIComponent(input.conversationId)}`)
    const plain = formatAlert(handoverAlert({ who, phone, reason, quote, scope: 'actions', chatUrl })).whatsapp.plain

    // Telegram first and regardless of the WhatsApp settings: it is free
    // and has no 24-hour window, so admins who opted in hear of it even
    // when WhatsApp would need an approved template.
    // Each member sees only what their Admin Chat scope allows.
    // "Alert staff on Telegram" in Settings → AI (on unless switched off).
    const telegram = (await telegramAlertsOn(input.accountId))
      ? await sendTelegramStaffAlert(input.accountId, { who, phone, quote, reason, chatUrl })
      : 0

    if (!aiConfig?.handoff_alert_enabled) return { ...empty, skipped: 'disabled', telegram }
    if (cleanNumbers(aiConfig.handoff_alert_numbers).length === 0) {
      return { ...empty, skipped: 'no_numbers', telegram }
    }

    const extras = aiConfig.handoff_alert_template ? await alertExtras(input.accountId, input.conversationId) : {}
    const { sent, failed } = await sendStaffAlert({
      accountId: input.accountId,
      numbers: aiConfig.handoff_alert_numbers,
      template: aiConfig.handoff_alert_template,
      templateParams: [who, phone, quote, reason],
      kind: 'handoff',
      mapping: mappingFor(aiConfig.handoff_alert_params, aiConfig.handoff_alert_template),
      values: { ...extras, customer_name: who, customer_phone: phone, customer_message: quote, reason },
      label: 'handoff-alert',
      text: plain,
    })

    return { sent, failed, skipped: null, telegram }
  } catch (err) {
    console.error('[handoff-alert] failed:', err instanceof Error ? err.message : err)
    return { ...empty, failed: [{ to: '(all)', error: err instanceof Error ? err.message : String(err) }] }
  }
}

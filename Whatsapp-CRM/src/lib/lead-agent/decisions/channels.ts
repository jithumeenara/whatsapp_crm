/**
 * Lead AI "ask the owner when stuck" — delivery on Telegram and WhatsApp.
 * Implements DecisionDelivery (contract.ts); the core calls it, never the
 * other way round for sending.
 *
 * Who is asked: the owners/admins (and supervisors once an ask is escalated)
 * the core names, who are linked, active Admin Chat members inside their
 * access dates, with alerts on — never a "reports" member (access.ts).
 *
 * Telegram: one inline-keyboard message; every button is signed for that one
 * person (tokens.ts). WhatsApp: reply buttons / a list, only while the
 * person's 24-hour window is open; outside it the existing staff-alert path
 * sends text with an "Open lead" link and no buttons.
 *
 * Never throws: an ask must not break the work that raised it. Every send
 * goes through fetch, so APP_ENV=development stops it (send-guard); numbers
 * are logged by their last four only and no phone number is in any text.
 */

import { prisma } from '@/lib/db'
import { alertLinks } from '@/lib/ai-agents/alerts'
import { withinServiceWindow } from '@/lib/admin-chat/brief-rules'
import { telegramAlertsOn } from '@/lib/ai/telegram-alert-setting'
import { escapeTelegram } from '@/lib/alerts/format'
import { sendStaffAlert } from '@/lib/whatsapp/staff-alert'
import { mappingFor } from '@/lib/whatsapp/alert-fields'
import { resolveWhatsAppConfig } from '@/lib/whatsapp/resolve-config'
import { decrypt } from '@/lib/whatsapp/encryption'
import { sendInteractiveButtons, sendInteractiveList, sendTextMessage } from '@/lib/whatsapp/meta-api'
import { maskForLog, phonesMatch } from '@/lib/whatsapp/phone-utils'
import type { DecisionAsk, DecisionCore, DecisionDelivery } from './contract'
import { findStaffMember, recipientMembers, type StaffChannel, type StaffMember } from './access'
import { rememberedMessages } from './lookup'
import { MAX_BATCH, renderTelegram, renderWhatsApp, renderWhatsAppFallback, type Links, type RenderOptions } from './render'

/** A batch message belongs to several decisions: its id is stored with this prefix so a typed reply never matches it. */
const BATCH_PREFIX = 'b|'

async function getCore(): Promise<DecisionCore> {
  return (await import('@/lib/lead-agent/decisions/core')).core
}

async function remember(accountId: string, ask: DecisionAsk, channel: StaffChannel, recipientKey: string, messageId: string, batch: boolean): Promise<void> {
  try {
    const core = await getCore()
    await core.rememberMessage({ accountId, decisionId: ask.decisionId, channel, recipientKey, messageId: batch ? `${BATCH_PREFIX}${messageId}` : messageId })
  } catch (err) {
    console.warn('[lead-decisions] could not remember a sent message:', err instanceof Error ? err.message : err)
  }
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function linksFor(asks: DecisionAsk[]): Links {
  if (asks.length !== 1) return { leadUrl: null, chatUrl: null }
  const l = alertLinks({ leadId: asks[0].leadId, conversationId: asks[0].conversationId })
  return { leadUrl: l.leadUrl, chatUrl: l.chatUrl }
}

async function adminChatOn(accountId: string): Promise<boolean> {
  const settings = await prisma.adminChatSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
  return Boolean(settings?.enabled)
}

// ── Telegram ───────────────────────────────────────────────────────────

async function sendTelegram(token: string, accountId: string, member: StaffMember, asks: DecisionAsk[], opts: RenderOptions = {}): Promise<boolean> {
  try {
    const r = renderTelegram(asks, member.recipientKey, linksFor(asks), opts)
    if (!r.keyboard.some((row) => row.some((b) => b.callback_data))) {
      console.warn('[lead-decisions] no answerable option for', maskForLog(member.address), '— not sent')
      return false
    }
    const { tgCall } = await import('@/lib/telegram/api')
    const sent = await tgCall<{ message_id: number }>(token, 'sendMessage', {
      chat_id: member.address,
      text: r.html,
      parse_mode: 'HTML',
      protect_content: true,
      reply_markup: { inline_keyboard: r.keyboard },
    })
    for (const ask of asks) await remember(accountId, ask, 'telegram', member.recipientKey, String(sent.message_id), asks.length > 1)
    return true
  } catch (err) {
    console.error('[lead-decisions] Telegram send failed for', maskForLog(member.address), '—', err instanceof Error ? err.message : err)
    return false
  }
}

// ── WhatsApp ───────────────────────────────────────────────────────────

interface WaContext {
  phoneNumberId: string
  accessToken: string
  /** The sending number's whatsapp_configs id, to look for the person's recent messages to THAT number. */
  configId: string | null
  /** The person has just written to this number (a reply or button press): the window is open. */
  open: boolean
}

async function waContext(accountId: string): Promise<WaContext | null> {
  try {
    const config = await resolveWhatsAppConfig({ accountId })
    return { phoneNumberId: config.phone_number_id, accessToken: decrypt(config.access_token), configId: config.id, open: false }
  } catch (err) {
    console.warn('[lead-decisions] no WhatsApp number to send from:', err instanceof Error ? err.message : err)
    return null
  }
}

/** The 24-hour window of this person with the sending number. */
async function windowOpen(accountId: string, member: StaffMember, ctx: WaContext, now: Date): Promise<boolean> {
  if (ctx.open) return true
  if (withinServiceWindow(member.lastInboundAt, now)) return true
  if (!ctx.configId) return false
  const since = new Date(now.getTime() - 24 * 60 * 60_000)
  const recent = await prisma.message
    .findMany({
      where: {
        sender_type: 'customer',
        created_at: { gte: since },
        conversation: {
          account_id: accountId,
          channel: 'whatsapp',
          whatsapp_config_id: ctx.configId,
          contact: { phone_normalized: { endsWith: member.address.slice(-8) } },
        },
      },
      select: { created_at: true, conversation: { select: { contact: { select: { phone_normalized: true } } } } },
      orderBy: { created_at: 'desc' },
      take: 20,
    })
    .catch(() => [] as Array<{ created_at: Date; conversation: { contact: { phone_normalized: string | null } | null } | null }>)
  return recent.some((m) => {
    const phone = m.conversation?.contact?.phone_normalized
    return Boolean(phone && phonesMatch(phone, member.address) && withinServiceWindow(m.created_at, now))
  })
}

async function sendWhatsAppFallback(accountId: string, member: StaffMember, asks: DecisionAsk[]): Promise<boolean> {
  const f = renderWhatsAppFallback(asks, linksFor(asks))
  const cfg = await prisma.aiConfig
    .findUnique({ where: { account_id: accountId }, select: { handoff_alert_template: true, handoff_alert_params: true } })
    .catch(() => null)
  const r = await sendStaffAlert({
    accountId,
    numbers: [member.address],
    template: cfg?.handoff_alert_template ?? null,
    templateParams: [f.who, '-', f.headline, f.reason],
    kind: 'handoff',
    mapping: mappingFor(cfg?.handoff_alert_params ?? null, cfg?.handoff_alert_template ?? null),
    values: { customer_name: f.who, customer_phone: '-', customer_message: f.headline, reason: f.reason },
    label: 'lead-decisions',
    text: f.plain,
  })
  return r.sent > 0
}

async function sendWhatsApp(accountId: string, ctx: WaContext, member: StaffMember, asks: DecisionAsk[], now: Date, opts: RenderOptions = {}): Promise<boolean> {
  if (await windowOpen(accountId, member, ctx, now)) {
    try {
      const r = renderWhatsApp(asks, member.recipientKey, linksFor(asks), opts)
      if (r) {
        const base = { phoneNumberId: ctx.phoneNumberId, accessToken: ctx.accessToken, to: member.address }
        const sent =
          r.kind === 'buttons'
            ? await sendInteractiveButtons({ ...base, headerText: r.header, bodyText: r.body, buttons: r.buttons })
            : await sendInteractiveList({ ...base, headerText: r.header, bodyText: r.body, buttonLabel: r.buttonLabel, sections: [{ rows: r.rows }] })
        for (const ask of asks) await remember(accountId, ask, 'whatsapp', member.recipientKey, sent.messageId, asks.length > 1)
        return true
      }
    } catch (err) {
      const text = (err instanceof Error ? err.message : String(err)).replace(/\d{8,15}/g, (n) => maskForLog(n))
        console.error('[lead-decisions] WhatsApp buttons failed for', maskForLog(member.address), '—', text)
        // The window may have closed after all: the link-only text is the way left.
    }
  }
  return sendWhatsAppFallback(accountId, member, asks)
}

// ── DecisionDelivery ───────────────────────────────────────────────────

export const delivery: DecisionDelivery = {
  async deliver({ accountId, asks, recipients }) {
    let delivered = 0
    try {
      const live = (Array.isArray(asks) ? asks : []).filter((a) => a && a.decisionId)
      if (live.length === 0 || !Array.isArray(recipients) || recipients.length === 0) return { delivered: 0 }
      if (!(await adminChatOn(accountId))) {
        console.warn(`[lead-decisions] not sent for ${accountId}: Admin Chat is off (Settings → Admin Chat).`)
        return { delivered: 0 }
      }
      const now = new Date()
      // Hours apply question by question: an urgent question reaches people at any time, a quiet one only inside
      // their hours, so one urgent item cannot carry the others through the night.
      const anyTime = await recipientMembers(accountId, recipients, { urgent: true, now })
      const inHours = live.some((a) => !a.urgent) ? await recipientMembers(accountId, recipients, { urgent: false, now }) : []
      const inHoursKeys = new Set(inHours.map((m) => `${m.channel}:${m.recipientKey}`))
      const asksFor = (m: StaffMember): DecisionAsk[] => live.filter((a) => a.urgent || inHoursKeys.has(`${m.channel}:${m.recipientKey}`))
      const members = anyTime.filter((m) => asksFor(m).length > 0)
      if (members.length === 0) {
        console.warn(`[lead-decisions] not sent for ${accountId}: nobody is linked, active and in hours with alerts on.`)
        return { delivered: 0 }
      }

      const tgMembers = members.filter((m) => m.channel === 'telegram')
      if (tgMembers.length > 0 && (await telegramAlertsOn(accountId))) {
        const { botForAccount } = await import('@/lib/telegram/store')
        const bot = await botForAccount(accountId).catch(() => null)
        if (!bot) console.warn(`[lead-decisions] no Telegram bot connected for ${accountId}.`)
        else {
          for (const m of tgMembers) for (const g of chunk(asksFor(m), MAX_BATCH)) if (await sendTelegram(bot.token, accountId, m, g)) delivered += 1
        }
      }

      const waMembers = members.filter((m) => m.channel === 'whatsapp')
      if (waMembers.length > 0) {
        const ctx = await waContext(accountId)
        if (ctx) {
          for (const m of waMembers) for (const g of chunk(asksFor(m), MAX_BATCH)) if (await sendWhatsApp(accountId, ctx, m, g, now)) delivered += 1
        }
      }
    } catch (err) {
      console.error('[lead-decisions] delivery failed:', err instanceof Error ? err.message : err)
    }
    return { delivered }
  },

  async markDecided({ accountId, decisionId, summary }) {
    try {
      const entries = await rememberedMessages(accountId, decisionId)
      if (entries.length === 0) return
      const line = /^✅/.test(summary) ? summary : `✅ ${summary}`
      const now = new Date()

      const tg = entries.filter((e) => e.channel === 'telegram' && !e.messageId.startsWith(BATCH_PREFIX) && /^\d+$/.test(e.messageId))
      if (tg.length > 0) {
        const { botForAccount } = await import('@/lib/telegram/store')
        const bot = await botForAccount(accountId).catch(() => null)
        if (bot) {
          const { editMessageText } = await import('@/lib/telegram/api')
          for (const e of tg) {
            try {
              await editMessageText(bot.token, { chatId: e.recipientKey, messageId: Number(e.messageId), html: escapeTelegram(line) })
            } catch (err) {
              console.warn('[lead-decisions] could not update a Telegram ask:', err instanceof Error ? err.message : err)
            }
          }
        }
      }

      const wa = entries.filter((e) => e.channel === 'whatsapp')
      if (wa.length > 0) {
        const ctx = await waContext(accountId)
        if (ctx) {
          for (const e of wa) {
            const member = await findStaffMember(accountId, 'whatsapp', e.recipientKey, now).catch(() => null)
            // A one-line note is plain text: it only arrives inside the 24-hour window.
            if (!member || !(await windowOpen(accountId, member, ctx, now))) continue
            try {
              await sendTextMessage({ phoneNumberId: ctx.phoneNumberId, accessToken: ctx.accessToken, to: member.address, text: line })
            } catch (err) {
              console.warn('[lead-decisions] could not confirm on WhatsApp for', maskForLog(member.address), '—', err instanceof Error ? err.message : err)
            }
          }
        }
      }
    } catch (err) {
      console.error('[lead-decisions] markDecided failed:', err instanceof Error ? err.message : err)
    }
  },
}

/**
 * Shows one ask to ONE verified person (the Send/Edit confirmation after
 * they answered). On WhatsApp `from` is the number they just wrote to, so
 * their window is open. Never throws.
 */
export async function deliverToMember(args: {
  accountId: string
  ask: DecisionAsk
  channel: StaffChannel
  senderKey: string
  from?: { phoneNumberId: string; accessToken: string }
}): Promise<boolean> {
  try {
    const member = await findStaffMember(args.accountId, args.channel, args.senderKey)
    if (!member) return false
    if (args.channel === 'telegram') {
      const { botForAccount } = await import('@/lib/telegram/store')
      const bot = await botForAccount(args.accountId).catch(() => null)
      return bot ? await sendTelegram(bot.token, args.accountId, member, [args.ask], { showTypedReply: true }) : false
    }
    const ctx = args.from ? { ...args.from, configId: null, open: true } : await waContext(args.accountId)
    return ctx ? await sendWhatsApp(args.accountId, ctx, member, [args.ask], new Date(), { showTypedReply: true }) : false
  } catch (err) {
    console.error('[lead-decisions] could not show the follow-up:', err instanceof Error ? err.message : err)
    return false
  }
}

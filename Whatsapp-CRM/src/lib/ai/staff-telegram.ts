/**
 * Important alerts to the team on Telegram, as well as WhatsApp.
 *
 * Telegram has no 24-hour window and no per-message charge, so an alert
 * always arrives as plain text — WhatsApp outside its window needs an
 * approved, paid template, and without one the alert is simply not sent.
 *
 * Who hears it, and what (the same rules Admin Chat itself applies, so a
 * Telegram link never shows more than Admin Chat would):
 *  - owners and admins who linked Admin Chat on Telegram, verified, active,
 *    with alerts on — and STILL owner/admin of this account (a removed or
 *    demoted member's old link no longer receives anything);
 *  - only inside the member's allowed days and hours;
 *  - scope 'reports' ("no personal details"): told a customer needs a
 *    person, without name, number or message; scope 'lookup': the number
 *    masked; scope 'actions': the full alert.
 * Never throws: an alert must not break the handover it reports.
 */
import { prisma } from '@/lib/db'
import { hasMinRole, isAccountRole } from '@/lib/auth/roles'
import { businessTimezone } from '@/lib/ai/human-date'
import { localNow, windowCheck } from '@/lib/admin-chat/rules'
import { formatAlert, type AlertInput } from '@/lib/alerts/format'
import { sendKeepingAlert } from '@/lib/alerts/telegram-send'
import { handoverAlert, maskPhone } from '@/lib/alerts/staff-alerts'

export interface StaffAlert {
  who: string
  phone: string
  quote: string
  reason: string
  /** Link to the chat (https, the app's own address); gives the alert an "Open chat" button. */
  chatUrl?: string | null
}

/** "919847012345" → "9198••••2345": enough to recognise, not to call. */
export const maskPhoneForAlert = maskPhone

/** The alert a member of this scope may see (Telegram HTML, every value escaped). */
export function alertFor(scope: string, a: StaffAlert): TelegramStaffPayload {
  return formatAlert(handoverAlert({ ...a, scope })).telegram
}

/** Who would get a Telegram alert, for the settings screen. Counts only. */
export interface TelegramAlertReach {
  /** Settings → Admin Chat is switched on. */
  admin_chat_on: boolean
  /** A Telegram bot is connected (Settings → Channels). */
  bot_connected: boolean
  /** Owners/admins linked on Telegram with alerts on. */
  recipients: number
  /** Of those, inside their allowed days and hours right now. */
  reachable_now: number
}

export async function telegramAlertReach(accountId: string, now: Date = new Date()): Promise<TelegramAlertReach> {
  const settings = await prisma.adminChatSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
  const { botForAccount } = await import('@/lib/telegram/store')
  const bot = await botForAccount(accountId).catch(() => null)
  const { telegramAlertMembers } = await import('./telegram-alert-setting')
  const { all, allowed } = await alertMembers(accountId, now, await telegramAlertMembers(accountId))
  return { admin_chat_on: Boolean(settings?.enabled), bot_connected: Boolean(bot), recipients: all.length, reachable_now: allowed.length }
}

/** A team member who linked Telegram through Admin Chat and can be picked
 *  for handover alerts. Name only — never the Telegram id. */
export interface TelegramAlertCandidate {
  id: string
  name: string
  /** Inside their Admin Chat days and hours right now. */
  in_hours_now: boolean
}

/** Everyone who can be picked: linked and verified on Telegram, active,
 *  and still owner/admin here. */
export async function telegramAlertCandidates(accountId: string, now: Date = new Date()): Promise<TelegramAlertCandidate[]> {
  const members = await prisma.adminChatMember.findMany({
    where: { account_id: accountId, channel: 'telegram', status: 'active', telegram_id: { not: null }, verified_at: { not: null } },
    select: { id: true, user_id: true, valid_from: true, valid_until: true, allowed_days: true, start_minute: true, end_minute: true },
    orderBy: { created_at: 'asc' },
  })
  if (members.length === 0) return []
  const profiles = await prisma.profile.findMany({
    where: { user_id: { in: [...new Set(members.map((m) => m.user_id))] } },
    select: { user_id: true, account_id: true, account_role: true, full_name: true },
  })
  const admins = new Map(
    profiles
      .filter((p) => p.account_id === accountId && isAccountRole(p.account_role) && hasMinRole(p.account_role, 'admin'))
      .map((p) => [p.user_id, p.full_name?.trim() || 'Team member']),
  )
  const local = localNow(await businessTimezone(accountId), now)
  return members
    .filter((m) => admins.has(m.user_id))
    .map((m) => ({ id: m.id, name: admins.get(m.user_id)!, in_hours_now: windowCheck(m, local).ok }))
}

/** Linked, verified, active Telegram members who are still owner/admin
 *  here (all), and those inside their window now (allowed).
 *
 *  `chosen` — the members picked in Settings → AI for handover alerts
 *  (ids of linked Admin Chat members; never a raw chat id). When given and
 *  not empty, exactly those get it; otherwise everyone with Alerts ticked
 *  in Admin Chat, as before. */
async function alertMembersFor(accountId: string, now: Date, chosen: string[]) {
  const members = await prisma.adminChatMember.findMany({
    where: {
      account_id: accountId,
      channel: 'telegram',
      status: 'active',
      ...(chosen.length > 0 ? { id: { in: chosen } } : { alerts_enabled: true }),
      telegram_id: { not: null },
      verified_at: { not: null },
    },
    select: {
      id: true, telegram_id: true, user_id: true, scope: true,
      valid_from: true, valid_until: true, allowed_days: true, start_minute: true, end_minute: true,
    },
  })
  // Everyone picked has since left, been unlinked or demoted: fall back to
  // the default (Alerts ticked in Admin Chat) rather than alert nobody —
  // the settings screen says "goes to admins with Alerts ticked" then too.
  if (members.length === 0) return null
  // Still an owner/admin of THIS account — the rule Admin Chat checks on
  // every question (engine.ts stillAdmin). A removed member is moved to a
  // holding account; a demoted one keeps the account but not the role.
  const profiles = await prisma.profile.findMany({
    where: { user_id: { in: [...new Set(members.map((m) => m.user_id))] } },
    select: { user_id: true, account_id: true, account_role: true },
  })
  const admins = new Set(
    profiles
      .filter((p) => p.account_id === accountId && isAccountRole(p.account_role) && hasMinRole(p.account_role, 'admin'))
      .map((p) => p.user_id),
  )
  const all = members.filter((m) => admins.has(m.user_id))
  if (all.length === 0) return null
  const local = localNow(await businessTimezone(accountId), now)
  return { all, allowed: all.filter((m) => windowCheck(m, local).ok) }
}

async function alertMembers(accountId: string, now: Date, chosen: string[] = []) {
  const picked = await alertMembersFor(accountId, now, chosen)
  if (picked) return picked
  if (chosen.length > 0) {
    const fallback = await alertMembersFor(accountId, now, [])
    if (fallback) return fallback
  }
  return { all: [], allowed: [] }
}

/** One Telegram message: HTML text, and optionally an inline keyboard of URL buttons. */
export interface TelegramStaffPayload {
  html: string
  replyMarkup?: { inline_keyboard: Array<Array<{ text: string; url: string }>> }
}

/** Sends one message to the given chats on the account's bot. Never throws. */
async function sendToChats(accountId: string, chats: string[], payload: TelegramStaffPayload): Promise<number> {
  const { botForAccount } = await import('@/lib/telegram/store')
  const bot = await botForAccount(accountId)
  if (!bot) {
    console.warn(`[staff-telegram] not sent for ${accountId}: no Telegram bot connected (Settings → Channels).`)
    return 0
  }
  const { tgCall } = await import('@/lib/telegram/api')
  let sent = 0
  for (const chat of chats) {
    try {
      await sendKeepingAlert((b) => tgCall(bot.token, 'sendMessage', b), {
        chat_id: chat, text: payload.html, parse_mode: 'HTML', protect_content: true,
        ...(payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {}),
      })
      sent++
    } catch (err) {
      console.error('[staff-telegram] send to alert number failed:', err instanceof Error ? err.message : err)
    }
  }
  return sent
}

export async function sendTelegramStaffAlert(accountId: string, alert: StaffAlert, now: Date = new Date()): Promise<number> {
  try {
    return await sendTelegramStaffMessage(accountId, (scope) => alertFor(scope, alert), now)
  } catch (err) {
    console.error('[staff-telegram] failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

/**
 * The recipient rules of the handover alert, for any message: the numbers set
 * in Settings → AI when verified, otherwise Admin Chat members (owner/admin,
 * active, inside their days and hours, alerts on, or the ones picked).
 * `render` builds the message for a member's scope, so a "reports" member
 * can be sent a version without personal details. Never throws.
 */
export async function sendTelegramStaffMessage(
  accountId: string,
  render: (scope: string) => TelegramStaffPayload,
  now: Date = new Date(),
): Promise<number> {
  try {
    // Every "nothing sent" says why in the log — an alert that silently
    // never arrives is the failure this exists to prevent.
    // Numbers set in Settings → AI: when any is verified, ONLY they get it
    // (owner's rule) — independent of Admin Chat.
    const { verifiedAlertChats } = await import('./telegram-alert-numbers')
    const numberChats = await verifiedAlertChats(accountId).catch(() => [] as string[])
    if (numberChats.length > 0) return sendToChats(accountId, numberChats, render('actions'))

    const settings = await prisma.adminChatSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
    if (!settings?.enabled) {
      console.warn(`[staff-telegram] not sent for ${accountId}: Admin Chat is off (Settings → Admin Chat).`)
      return 0
    }
    const chosen = await import('./telegram-alert-setting').then((m) => m.telegramAlertMembers(accountId)).catch(() => [] as string[])
    const { all, allowed } = await alertMembers(accountId, now, chosen)
    if (allowed.length === 0) {
      console.warn(
        `[staff-telegram] not sent for ${accountId}: ${all.length === 0 ? 'no admin linked on Telegram with alerts on' : 'every recipient is outside their Admin Chat hours'}.`,
      )
      return 0
    }

    const { botForAccount } = await import('@/lib/telegram/store')
    const bot = await botForAccount(accountId)
    if (!bot) {
      console.warn(`[staff-telegram] not sent for ${accountId}: no Telegram bot connected (Settings → Channels).`)
      return 0
    }
    const { tgCall } = await import('@/lib/telegram/api')
    let sent = 0
    for (const m of allowed) {
      try {
        const payload = render(m.scope)
        await sendKeepingAlert((b) => tgCall(bot.token, 'sendMessage', b), {
          chat_id: m.telegram_id, text: payload.html, parse_mode: 'HTML', protect_content: true,
          ...(payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {}),
        })
        sent++
      } catch (err) {
        console.error('[staff-telegram] send failed:', err instanceof Error ? err.message : err)
      }
    }
    return sent
  } catch (err) {
    console.error('[staff-telegram] failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

/**
 * An account warning to the same admins on Telegram (no customer details in
 * it — e.g. "WhatsApp number quality is now low"), laid out by the shared
 * alert format. Same recipients and rules as the handover alert; respects
 * "Alert staff on Telegram". Never throws. Returns how many it reached.
 */
export async function sendTelegramAdminNotice(accountId: string, alert: AlertInput | string, now: Date = new Date()): Promise<number> {
  try {
    const { telegramAlertsOn } = await import('./telegram-alert-setting')
    if (!(await telegramAlertsOn(accountId))) return 0
    const settings = await prisma.adminChatSettings.findUnique({ where: { account_id: accountId }, select: { enabled: true } })
    if (!settings?.enabled) return 0
    const { allowed } = await alertMembers(accountId, now)
    if (allowed.length === 0) return 0
    const { botForAccount } = await import('@/lib/telegram/store')
    const bot = await botForAccount(accountId)
    if (!bot) return 0
    const { tgCall } = await import('@/lib/telegram/api')
    // A plain string (the Leads morning summary, still its own text) keeps its old conversion.
    const payload: TelegramStaffPayload =
      typeof alert === 'string'
        ? { html: (await import('@/lib/telegram/format')).toTelegramHtml(alert.slice(0, 1500)) }
        : formatAlert(alert).telegram
    let sent = 0
    for (const m of allowed) {
      try {
        await sendKeepingAlert((b) => tgCall(bot.token, 'sendMessage', b), {
          chat_id: m.telegram_id, text: payload.html, parse_mode: 'HTML', protect_content: true,
          ...(payload.replyMarkup ? { reply_markup: payload.replyMarkup } : {}),
        })
        sent++
      } catch (err) {
        console.error('[staff-telegram] notice failed:', err instanceof Error ? err.message : err)
      }
    }
    return sent
  } catch (err) {
    console.error('[staff-telegram] notice failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

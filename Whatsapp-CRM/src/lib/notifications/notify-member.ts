/**
 * notifyMember — the one helper every "tell this person" call goes through.
 *
 * One call does three things for ONE team member:
 *   1. stores the alert (member_notifications) so it shows in the bell —
 *      always, whatever Telegram does;
 *   2. sends it to the member's own Telegram when they linked one, switched
 *      this kind on, and are not in quiet hours (urgent alerts ignore quiet
 *      hours);
 *   3. sends a web push, best effort, under the same preferences.
 *
 * Rules:
 *  - never throws: an alert must not break the work it reports;
 *  - a switched-off member (deactivateMember moves them to a holding
 *    account) is skipped: nothing stored, nothing sent;
 *  - the same dedupeKey for the same member stores and sends once;
 *  - phone numbers are shortened to "…1234" in everything stored or sent;
 *  - the link is a path inside the app; the Telegram "Open" button is built
 *    from the app's own https address only;
 *  - every Telegram send goes through fetch, so APP_ENV=development stops it.
 *
 * No next/server imports: this is reachable from the sweeps started by server.ts.
 */
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { isAccountRole } from '@/lib/auth/roles'
import { isOnShift, parseWorkingHours } from '@/lib/agents/working-hours'
import { formatAlert, type AlertTone } from '@/lib/alerts/format'
import { sendPushToUser } from '@/lib/push'
import { TelegramApiError, tgCall } from '@/lib/telegram/api'
import { botForAccount } from '@/lib/telegram/store'
import {
  cleanLine, isAlertKind, kindEnabled, maskPhones, relativeLink, URGENT_BY_DEFAULT,
  type AlertKind, type TelegramStatus,
} from './member-alerts'

export interface NotifyMemberInput {
  accountId: string
  userId: string
  kind: AlertKind
  title: string
  body?: string
  /** A few short labelled lines under the title (Telegram and the bell). */
  fields?: Array<{ label: string; value: string }>
  /** A path inside the app, e.g. "/leads/<id>". */
  link?: string | null
  leadId?: string | null
  conversationId?: string | null
  /** Urgent alerts ignore the member's quiet hours. customer_wants_person is urgent unless said otherwise. */
  urgent?: boolean
  /** The same key for the same member stores and sends once. Leave out for "always new". */
  dedupeKey?: string
  /** Store it and push it, but send nothing on Telegram (the person already hears it there another way). */
  skipTelegram?: boolean
  /** Store it (and Telegram, unless skipTelegram) but send no web push: the person already gets one another way. */
  skipPush?: boolean
  now?: Date
}

export interface NotifyMemberResult {
  /** The alert is in the member's list. False when skipped or a duplicate. */
  stored: boolean
  telegram: TelegramStatus
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

export const BLOCKED_MESSAGE = 'You blocked the bot — open Telegram and press Start again.'
const FAILED_MESSAGE = 'Telegram did not accept the alert. Use Send test alert, or Reconnect.'

const TONE: Record<AlertKind, AlertTone> = {
  lead_assigned: 'info',
  customer_wants_person: 'warn',
  callback_booked: 'success',
  callback_cancelled: 'warn',
  callback_moved: 'info',
  lead_ai_decision: 'warn',
  reminder: 'info',
  system: 'success',
}

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
}

/** Telegram says "forbidden" (403) or "chat not found" when the person blocked the bot or never pressed Start. */
function isBlocked(err: unknown): boolean {
  // tgCall rewrites Telegram's words into plain ones, so the original is kept in `description`.
  return err instanceof TelegramApiError && (err.status === 403 || (err.status === 400 && /chat not found/i.test(`${err.description ?? ''} ${err.message}`)))
}

/** Busy (429), gateway errors (502-504), or the request never got an answer (status 0 / not a Telegram error): try again later, nobody to blame. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof TelegramApiError)) return true
  return err.status === 0 || err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504
}

export async function notifyMember(input: NotifyMemberInput): Promise<NotifyMemberResult> {
  try {
    return await run(input)
  } catch (err) {
    console.error('[notify-member] failed:', err instanceof Error ? err.message : err)
    return { stored: false, telegram: 'skipped' }
  }
}

async function run(input: NotifyMemberInput): Promise<NotifyMemberResult> {
  const skipped: NotifyMemberResult = { stored: false, telegram: 'skipped' }
  const now = input.now ?? new Date()
  const title = cleanLine(maskPhones(String(input.title ?? '')), 120)
  if (!UUID(input.accountId) || !UUID(input.userId) || !isAlertKind(input.kind) || !title) return skipped

  // 1. Still an active member of THIS workspace. A removed member sits in a holding account.
  const profile = await prisma.profile.findFirst({
    where: { account_id: input.accountId, user_id: input.userId },
    select: { account_role: true, working_hours: true },
  })
  if (!profile || !isAccountRole(profile.account_role)) return skipped

  const link = await prisma.memberTelegramLink
    .findUnique({ where: { account_id_user_id: { account_id: input.accountId, user_id: input.userId } } })
    .catch(() => null) // migration 219 not applied yet: no link, alerts still stored below

  const urgent = input.urgent ?? URGENT_BY_DEFAULT.has(input.kind)
  const kindOn = kindEnabled(link?.kinds, input.kind)
  const quiet = Boolean(link?.quiet_outside_hours) && !urgent && !isOnShift(parseWorkingHours(profile.working_hours), now)
  const wanted = kindOn && !quiet
  const linked = Boolean(link?.verified_at && link.telegram_chat_id)

  let status: TelegramStatus = input.skipTelegram ? 'skipped' : !linked ? 'not_linked' : wanted ? 'skipped' : 'muted'

  const fieldLines = (input.fields ?? [])
    .map((f) => ({ label: cleanLine(f?.label, 30), value: cleanLine(maskPhones(String(f?.value ?? '')), 160) }))
    .filter((f) => f.label && f.value)
  const body = cleanLine([maskPhones(String(input.body ?? '')), ...fieldLines.map((f) => f.value)].filter(Boolean).join(' · '), 400)
  const path = relativeLink(input.link)

  // 2. Store it. A second call with the same key is a duplicate: nothing more happens.
  let rowId: string
  try {
    const row = await prisma.memberNotification.create({
      data: {
        account_id: input.accountId,
        user_id: input.userId,
        kind: input.kind,
        title,
        body,
        link: path,
        lead_id: input.leadId && UUID(input.leadId) ? input.leadId : null,
        conversation_id: input.conversationId && UUID(input.conversationId) ? input.conversationId : null,
        urgent,
        telegram_status: status,
        dedupe_key: cleanLine(input.dedupeKey ?? `n:${randomUUID()}`, 200) || `n:${randomUUID()}`,
      },
      select: { id: true },
    })
    rowId = row.id
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return skipped
    throw err
  }

  // 3. Telegram.
  if (linked && wanted && link && !input.skipTelegram) {
    status = await sendToTelegram({
      accountId: input.accountId,
      linkId: link.id,
      chatId: link.telegram_chat_id as string,
      kind: input.kind,
      title,
      headline: cleanLine(maskPhones(String(input.body ?? '')), 160),
      fields: fieldLines,
      url: path && appBase() ? `${appBase()}${path}` : null,
    })
    if (status === 'sent' && link.last_error) {
      await prisma.memberTelegramLink.updateMany({ where: { id: link.id, account_id: input.accountId }, data: { last_error: null } }).catch(() => {})
    }
  }

  // 4. Push, under the same choices.
  if (wanted && !input.skipPush) {
    // A push that fails (or throws before it returns a promise) must not undo an alert already stored and sent.
    try {
      await sendPushToUser(input.userId, {
        title,
        body: body.slice(0, 160),
        tag: `member-alert-${rowId}`,
        ...(path ? { data: { url: path } } : {}),
      })
    } catch (err) {
      console.error('[notify-member] push failed:', err instanceof Error ? err.message : err)
    }
  }

  // 5. What happened on Telegram, on the row.
  if ((status !== 'skipped' || !linked) && !input.skipTelegram) {
    await prisma.memberNotification.updateMany({ where: { id: rowId, account_id: input.accountId }, data: { telegram_status: status } }).catch(() => {})
  }
  return { stored: true, telegram: status }
}

async function sendToTelegram(a: {
  accountId: string
  linkId: string
  chatId: string
  kind: AlertKind
  title: string
  headline: string
  fields: Array<{ label: string; value: string }>
  url: string | null
}): Promise<TelegramStatus> {
  try {
    const bot = await botForAccount(a.accountId)
    if (!bot) return 'skipped'
    const alert = formatAlert({
      tone: TONE[a.kind],
      title: a.title,
      headline: a.headline,
      fields: a.fields,
      buttons: a.url ? [{ text: 'Open', url: a.url }] : [],
    })
    const body: Record<string, unknown> = {
      chat_id: a.chatId,
      text: alert.telegram.html,
      parse_mode: 'HTML',
      protect_content: true,
      ...(alert.telegram.replyMarkup ? { reply_markup: alert.telegram.replyMarkup } : {}),
    }
    try {
      await tgCall(bot.token, 'sendMessage', body)
    } catch (err) {
      // Telegram refused the Open button (400 naming the button or its url): the alert still
      // matters more than the button, so send it once more without it. A block (403),
      // "chat not found" or a transient error is not retried.
      const refusedButton = err instanceof TelegramApiError && err.status === 400 && /button|url/i.test(`${err.description ?? ''}`) && !/chat not found/i.test(err.description ?? '')
      if (!body.reply_markup || !refusedButton) throw err
      console.warn('[notify-member] Open button refused, sending the alert without it:', err instanceof Error ? err.message : err)
      const { reply_markup: _dropped, ...withoutButton } = body
      void _dropped
      await tgCall(bot.token, 'sendMessage', withoutButton)
    }
    return 'sent'
  } catch (err) {
    console.error('[notify-member] telegram send failed:', err instanceof Error ? err.message : err)
    // A block / never-pressed-Start is the member's to fix. A busy Telegram (429), a gateway error
    // or a timeout is Telegram's or the network's: this alert failed, but the card shows no warning.
    if (!isTransient(err)) {
      await prisma.memberTelegramLink
        .updateMany({
          where: { id: a.linkId, account_id: a.accountId },
          data: { last_error: isBlocked(err) ? BLOCKED_MESSAGE : FAILED_MESSAGE, last_failed_at: new Date() },
        })
        .catch(() => {})
    }
    return 'failed'
  }
}

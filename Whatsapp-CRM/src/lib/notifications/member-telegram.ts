/**
 * A member links their OWN Telegram for the alerts about their own leads.
 *
 * Not Admin Chat (that is for owners/admins behind an authenticator code) and
 * not the owner's alert-number list: this is self-service for every member.
 *
 *   1. The member presses "Connect Telegram" (POST /api/me/telegram-link):
 *      a one-time code of 24 characters is made, stored hashed, valid 15
 *      minutes, and returned as https://t.me/<bot>?start=mb<code>.
 *   2. They open it and press Start. The bot receives "/start mb<code>"
 *      (src/lib/telegram/inbound.ts hands it to handleMemberLinkMessage).
 *   3. The code is matched against THIS account's bot only, must be unexpired
 *      and unused (a conditional update, so exactly one press wins), and the
 *      Telegram account must not already belong to another member. Then the
 *      Telegram user and chat are saved and the code is cleared.
 *
 * Every query carries account_id. The code is never stored or logged in
 * clear. No next/server imports (the Telegram webhook graph can be reached
 * from the server's own start-up code).
 */
import crypto from 'node:crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { isAccountRole } from '@/lib/auth/roles'
import { tgCall } from '@/lib/telegram/api'
import { notifyMember } from './notify-member'
import {
  cleanLine, kindsToStored, linkStatusOf, parseKinds,
  type AlertKind, type LinkStatus,
} from './member-alerts'

export const START_PREFIX = 'mb'
export const CODE_TTL_MS = 15 * 60_000
const START_RE = /^mb[A-Za-z0-9_-]{24}$/

export function hashCode(code: string): string {
  return crypto.createHash('sha256').update(`member-tg:${code}`).digest('hex')
}

/** A start payload is "mb" + 24 url-safe characters (Telegram allows 64 of [A-Za-z0-9_-]). */
export function isMemberStartPayload(payload: string | null | undefined): payload is string {
  return typeof payload === 'string' && START_RE.test(payload)
}

/** Display name for the card: "Anu (@anu_k)", from what Telegram reports. */
export function telegramDisplayName(u: { firstName?: string | null; username?: string | null }): string {
  const first = cleanLine(u.firstName ?? '', 40)
  const handle = /^[A-Za-z0-9_]{3,32}$/.test(u.username ?? '') ? `@${u.username}` : ''
  return [first, handle && first ? `(${handle})` : handle].filter(Boolean).join(' ') || 'Telegram user'
}

// ── Start a link ───────────────────────────────────────────────────────────

export type StartResult =
  | { ok: true; payload: string; expiresAt: Date }
  | { ok: false; error: 'already_linked' }

/**
 * Makes (or renews) the member's one-time code. A member who is already
 * linked and healthy must disconnect first; one whose link broke (blocked
 * bot) or who is waiting/expired gets a fresh code and starts clean.
 */
export async function startMemberLink(a: { accountId: string; userId: string; now?: Date }): Promise<StartResult> {
  const now = a.now ?? new Date()
  const existing = await prisma.memberTelegramLink.findUnique({
    where: { account_id_user_id: { account_id: a.accountId, user_id: a.userId } },
    select: { verified_at: true, last_error: true },
  })
  if (existing?.verified_at && !existing.last_error) return { ok: false, error: 'already_linked' }
  const code = crypto.randomBytes(18).toString('base64url') // 24 characters
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS)
  const fresh = {
    code_hash: hashCode(code),
    code_expires_at: expiresAt,
    telegram_user_id: null,
    telegram_chat_id: null,
    telegram_name: null,
    verified_at: null,
    last_error: null,
    last_failed_at: null,
  }
  await prisma.memberTelegramLink.upsert({
    where: { account_id_user_id: { account_id: a.accountId, user_id: a.userId } },
    create: { account_id: a.accountId, user_id: a.userId, ...fresh },
    update: fresh,
  })
  return { ok: true, payload: `${START_PREFIX}${code}`, expiresAt }
}

// ── The bot's side ─────────────────────────────────────────────────────────

export type CompleteResult =
  | { ok: true; userId: string; firstName: string | null }
  | { ok: false; reason: 'invalid' | 'taken' | 'not_member' }

/**
 * Finishes the link. Wrong, expired or already-used codes all answer
 * "invalid" — no detail about which. `accountId` is the account of the bot
 * that received the message: a code from another workspace never matches.
 */
export async function completeMemberLink(a: {
  accountId: string
  code: string
  telegramUserId: string
  chatId: string
  displayName: string
  now?: Date
}): Promise<CompleteResult> {
  const now = a.now ?? new Date()
  const row = await prisma.memberTelegramLink.findFirst({
    where: { account_id: a.accountId, code_hash: hashCode(a.code), code_expires_at: { gt: now } },
    select: { id: true, user_id: true },
  })
  if (!row) return { ok: false, reason: 'invalid' }

  const profile = await prisma.profile.findFirst({
    where: { account_id: a.accountId, user_id: row.user_id },
    select: { account_role: true, full_name: true },
  })
  if (!profile || !isAccountRole(profile.account_role)) return { ok: false, reason: 'not_member' }

  // One Telegram account, one member.
  const other = await prisma.memberTelegramLink.findFirst({
    where: { account_id: a.accountId, telegram_user_id: a.telegramUserId, NOT: { id: row.id } },
    select: { id: true },
  })
  if (other) return { ok: false, reason: 'taken' }

  try {
    // Single use: only the first press finds the code still in place.
    const done = await prisma.memberTelegramLink.updateMany({
      where: { id: row.id, account_id: a.accountId, code_hash: hashCode(a.code), code_expires_at: { gt: now } },
      data: {
        telegram_user_id: a.telegramUserId,
        telegram_chat_id: a.chatId,
        telegram_name: a.displayName,
        verified_at: now,
        code_hash: null,
        code_expires_at: null,
        last_error: null,
        last_failed_at: null,
      },
    })
    if (done.count === 0) return { ok: false, reason: 'invalid' }
  } catch (err) {
    // The unique index (account, telegram user) caught a race with another member.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { ok: false, reason: 'taken' }
    throw err
  }
  const first = (profile.full_name ?? '').trim().split(/\s+/)[0] ?? ''
  return { ok: true, userId: row.user_id, firstName: first ? cleanLine(first, 30) : null }
}

/** A few tries per Telegram account, in memory (a restart forgives; it only slows guessing). */
const attempts = new Map<string, { n: number; resetAt: number }>()
const MAX_ATTEMPTS = 8
const WINDOW_MS = 10 * 60_000

export function senderThrottled(key: string, now: number = Date.now()): boolean {
  if (attempts.size > 5_000) for (const [k, v] of attempts) if (v.resetAt <= now) attempts.delete(k)
  const e = attempts.get(key)
  if (!e || e.resetAt <= now) {
    attempts.set(key, { n: 1, resetAt: now + WINDOW_MS })
    return false
  }
  e.n += 1
  return e.n > MAX_ATTEMPTS
}

export function resetThrottleForTests() {
  attempts.clear()
}

interface MemberStartEvent {
  chatId: string
  from: { id: string; firstName: string; username: string | null }
  startPayload: string | null
  businessConnectionId?: string | null
}

async function businessName(accountId: string): Promise<string> {
  const company = await prisma.companyProfile.findFirst({ where: { account_id: accountId }, select: { display_name: true, legal_name: true } }).catch(() => null)
  const named = cleanLine(company?.display_name || company?.legal_name || '', 60)
  if (named) return named
  const account = await prisma.account.findUnique({ where: { id: accountId }, select: { name: true } }).catch(() => null)
  return cleanLine(account?.name ?? '', 60) || 'your business'
}

export const REPLY = {
  invalid: 'This link has expired or was already used. Open Settings → Members in the CRM and press Connect Telegram again.',
  taken: 'This Telegram account is already connected to another member. Disconnect it there first, or use a different Telegram account.',
  slow: 'Too many tries. Please wait a few minutes and open a fresh link from the CRM.',
  unavailable: 'Something went wrong on our side. Please try the link again in a minute.',
} as const

/**
 * Called by the Telegram webhook for a private "/start mb<code>". Returns
 * { handled: true } once it answered (whatever the outcome), or null when the
 * message is not a member link — then the webhook carries on exactly as before.
 */
export async function handleMemberLinkMessage(
  bot: { token: string; accountId: string },
  event: MemberStartEvent,
): Promise<{ handled: true; reason: string } | null> {
  if (event.businessConnectionId || !isMemberStartPayload(event.startPayload)) return null
  const say = (text: string) =>
    tgCall(bot.token, 'sendMessage', { chat_id: event.chatId, text, protect_content: true }).catch((err) =>
      console.error('[member-telegram] reply failed:', err instanceof Error ? err.message : err),
    )
  if (senderThrottled(`${bot.accountId}:${event.from.id}`)) {
    await say(REPLY.slow)
    return { handled: true, reason: 'member_link' }
  }
  try {
    const displayName = telegramDisplayName({ firstName: event.from.firstName, username: event.from.username })
    const result = await completeMemberLink({
      accountId: bot.accountId,
      code: event.startPayload.slice(START_PREFIX.length),
      telegramUserId: event.from.id,
      chatId: event.chatId,
      displayName,
    })
    if (result.ok) {
      try {
        const { audit, webhookCtx } = await import('@/lib/audit')
        await audit(webhookCtx(bot.accountId, 'telegram'), {
          action: 'member.telegram_linked',
          target: { type: 'member', id: result.userId },
          meta: { telegram_name: displayName },
        })
      } catch {
        /* the audit log keeps its own fallback; linking is done */
      }
      // So a link made with somebody else's hands cannot stay quiet: the member sees it in their bell.
      // Bell only: the new Telegram already got its own "Linked" reply below.
      try {
        await notifyMember({
          accountId: bot.accountId,
          userId: result.userId,
          kind: 'system',
          title: `Telegram account ${displayName} was connected`,
          body: 'Not you? Open Settings → Members and press Disconnect.',
          link: '/settings?tab=members',
          skipTelegram: true,
        })
      } catch {
        /* notifyMember never throws; linking is done either way */
      }
      const name = await businessName(bot.accountId)
      await say(`✅ Linked to ${name}${result.firstName ? ` as ${result.firstName}` : ''}. You'll get your lead alerts here.`)
    } else {
      await say(result.reason === 'taken' ? REPLY.taken : REPLY.invalid)
    }
  } catch (err) {
    console.error('[member-telegram] linking failed:', err instanceof Error ? err.message : err)
    await say(REPLY.unavailable)
  }
  return { handled: true, reason: 'member_link' }
}

// ── The member's own screen ────────────────────────────────────────────────

export interface MyTelegramState {
  status: LinkStatus
  /** The Telegram account, as "Anu (@anu_k)"; null unless linked. */
  name: string | null
  linked_at: string | null
  /** Why the last alert did not arrive, in plain words. */
  last_error: string | null
  /** When the code in a "waiting" link runs out. */
  expires_at: string | null
  kinds: Record<AlertKind, boolean>
  quiet_outside_hours: boolean
}

export async function myTelegramState(accountId: string, userId: string, now: Date = new Date()): Promise<MyTelegramState> {
  const row = await prisma.memberTelegramLink
    .findUnique({ where: { account_id_user_id: { account_id: accountId, user_id: userId } } })
    .catch(() => null)
  const status = linkStatusOf(row, now)
  return {
    status,
    name: status === 'linked' ? row?.telegram_name ?? null : null,
    linked_at: status === 'linked' && row?.verified_at ? row.verified_at.toISOString() : null,
    last_error: status === 'linked' ? row?.last_error ?? null : null,
    expires_at: status === 'waiting' && row?.code_expires_at ? row.code_expires_at.toISOString() : null,
    kinds: parseKinds(row?.kinds),
    quiet_outside_hours: Boolean(row?.quiet_outside_hours),
  }
}

/** The account's Telegram bot, by username only. null = no bot connected. */
export async function botUsername(accountId: string): Promise<string | null> {
  const row = await prisma.telegramBot.findUnique({ where: { account_id: accountId }, select: { username: true, status: true } }).catch(() => null)
  if (!row || row.status === 'disconnected' || !/^[A-Za-z0-9_]{3,64}$/.test(row.username)) return null
  return row.username
}

export interface PrefsInput {
  kinds?: Partial<Record<AlertKind, boolean>>
  quiet_outside_hours?: boolean
}

/** Saves a member's alert choices (creates the row when they have not linked yet). */
export async function saveMemberPrefs(accountId: string, userId: string, prefs: PrefsInput): Promise<void> {
  const current = await prisma.memberTelegramLink.findUnique({
    where: { account_id_user_id: { account_id: accountId, user_id: userId } },
    select: { kinds: true },
  })
  const merged = { ...parseKinds(current?.kinds), ...(prefs.kinds ?? {}) }
  const data = {
    kinds: kindsToStored(merged) as Prisma.InputJsonValue,
    ...(prefs.quiet_outside_hours !== undefined ? { quiet_outside_hours: prefs.quiet_outside_hours } : {}),
  }
  await prisma.memberTelegramLink.upsert({
    where: { account_id_user_id: { account_id: accountId, user_id: userId } },
    create: { account_id: accountId, user_id: userId, ...data },
    update: data,
  })
}

/** Takes the Telegram link off a member (their choices stay). True when there was something to remove. */
export async function unlinkMember(accountId: string, userId: string): Promise<boolean> {
  const r = await prisma.memberTelegramLink.updateMany({
    where: { account_id: accountId, user_id: userId, OR: [{ telegram_user_id: { not: null } }, { code_hash: { not: null } }, { verified_at: { not: null } }] },
    data: {
      telegram_user_id: null, telegram_chat_id: null, telegram_name: null, verified_at: null,
      code_hash: null, code_expires_at: null, last_error: null, last_failed_at: null,
    },
  })
  return r.count > 0
}

export type MemberTelegramBadge = 'linked' | 'waiting' | 'not_linked'
/** The admin list also tells a link that broke (blocked bot): connected, but alerts do not arrive. */
export type MemberTelegramStatus = MemberTelegramBadge | 'broken'

/**
 * Per member of the account, for the admin's list: only a status word, never a Telegram id. A link that
 * broke (blocked bot) is "broken": that member gets no alerts on Telegram until they reconnect, and the
 * row offers Disconnect and Remind.
 */
export function memberTelegramBadges(accountId: string, now: Date = new Date()): Promise<Map<string, MemberTelegramStatus>> {
  return badgeMap(accountId, now, true)
}

/** The same, with a broken link counted as "not_linked" (what this list said before "broken" existed). */
export function telegramBadges(accountId: string, now: Date = new Date()): Promise<Map<string, MemberTelegramBadge>> {
  return badgeMap(accountId, now, false) as Promise<Map<string, MemberTelegramBadge>>
}

async function badgeMap(accountId: string, now: Date, keepBroken: boolean): Promise<Map<string, MemberTelegramStatus>> {
  const rows = await prisma.memberTelegramLink
    .findMany({
      where: { account_id: accountId },
      select: { user_id: true, verified_at: true, code_hash: true, code_expires_at: true, last_error: true },
      take: 1000,
    })
    .catch(() => [])
  const out = new Map<string, MemberTelegramStatus>()
  for (const r of rows) {
    const s = linkStatusOf(r, now)
    out.set(r.user_id, s === 'linked' ? (r.last_error ? (keepBroken ? 'broken' : 'not_linked') : 'linked') : s === 'waiting' ? 'waiting' : 'not_linked')
  }
  return out
}


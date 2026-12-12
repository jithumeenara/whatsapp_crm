/**
 * Reads and writes of a member's stored alerts (the bell's "Alerts" list).
 *
 * Every query is for ONE member: user_id AND account_id come from the
 * signed-in session, never from the request, so nobody can read or mark
 * somebody else's alerts by guessing an id.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { isAlertKind, type AlertKind, type TelegramStatus } from './member-alerts'

export const PAGE_SIZE = 30
export const KEEP_DAYS = 90

export interface AlertItem {
  id: string
  kind: AlertKind
  title: string
  body: string
  /** A path inside the app, or null. */
  link: string | null
  urgent: boolean
  unread: boolean
  created_at: string
  telegram_status: TelegramStatus
}

export interface AlertPage {
  items: AlertItem[]
  /** Pass as `before` to get the next, older page; null = no more. */
  next: string | null
  unread: number
}

/** A real uuid. 36 hex characters and dashes in the wrong places would reach the database, which cannot cast them (a 500). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * "<time>|<id>" — keyset paging, stable while new alerts arrive at the top.
 * The time is the database's own, with its microseconds, as text: a JS Date
 * keeps only milliseconds, and a cursor cut to the millisecond skipped or
 * repeated alerts created within the same millisecond.
 */
export function encodeCursor(createdAt: string, id: string): string {
  return `${createdAt}|${id}`
}

/** 2026-12-07T10:00:00Z, with up to six fractional digits. */
const CURSOR_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

/** JavaScript rolls 31 February over to March; a real date prints back as it was written. */
function sameCalendarMoment(at: string): boolean {
  return new Date(at).toISOString().slice(0, 19) === at.slice(0, 19)
}

export function decodeCursor(raw: unknown): { at: string; id: string } | null {
  if (typeof raw !== 'string') return null
  const [at, id] = raw.split('|')
  if (!at || !CURSOR_TIME_RE.test(at) || Number.isNaN(new Date(at).getTime()) || !sameCalendarMoment(at) || !id || !UUID_RE.test(id)) return null
  return { at, id }
}

export async function unreadAlertCount(accountId: string, userId: string): Promise<number> {
  return prisma.memberNotification.count({ where: { account_id: accountId, user_id: userId, read_at: null } })
}

export async function listAlerts(a: { accountId: string; userId: string; before?: string | null; limit?: number }): Promise<AlertPage> {
  const limit = Math.min(Math.max(a.limit ?? PAGE_SIZE, 1), 50)
  const cursor = decodeCursor(a.before)
  // Compared in the database on (created_at, id), at the database's own precision.
  // "::int": Prisma sends a JS number as bigint. cursor_at is the time as text for the next cursor.
  const rows = await prisma.$queryRaw<
    Array<{
      id: string; kind: string; title: string; body: string; link: string | null; urgent: boolean
      read_at: Date | null; created_at: Date; telegram_status: string; cursor_at: string
    }>
  >(Prisma.sql`
    SELECT id::text AS id, kind, title, body, link, urgent, read_at, created_at, telegram_status,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM member_notifications
    WHERE account_id = ${a.accountId}::uuid AND user_id = ${a.userId}::uuid
      ${cursor ? Prisma.sql`AND (created_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}::int`)
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  const unread = await unreadAlertCount(a.accountId, a.userId)
  return {
    items: page.map((r) => ({
      id: r.id,
      kind: isAlertKind(r.kind) ? r.kind : 'system',
      title: r.title,
      body: r.body,
      link: r.link,
      urgent: r.urgent,
      unread: r.read_at === null,
      created_at: r.created_at.toISOString(),
      telegram_status: r.telegram_status as TelegramStatus,
    })),
    next: rows.length > limit && last ? encodeCursor(last.cursor_at, last.id) : null,
    unread,
  }
}

/** True when the alert is this member's (it exists and was unread or already read). */
export async function markAlertRead(accountId: string, userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false
  const owned = await prisma.memberNotification.findFirst({ where: { id, account_id: accountId, user_id: userId }, select: { id: true } })
  if (!owned) return false
  await prisma.memberNotification.updateMany({ where: { id, account_id: accountId, user_id: userId, read_at: null }, data: { read_at: new Date() } })
  return true
}

export async function markAllAlertsRead(accountId: string, userId: string): Promise<number> {
  const r = await prisma.memberNotification.updateMany({ where: { account_id: accountId, user_id: userId, read_at: null }, data: { read_at: new Date() } })
  return r.count
}

/** Daily: alerts older than 90 days. Always a WHERE on created_at. */
export async function purgeOldAlerts(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86_400_000)
  const r = await prisma.memberNotification.deleteMany({ where: { created_at: { lt: cutoff } } })
  return r.count
}

/** The table is not there (migration 219 not applied yet), as opposed to any other database trouble. */
export function isMissingTable(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === 'P2021') return true
  return /relation\b.*does not exist/i.test(err instanceof Error ? err.message : String(err))
}

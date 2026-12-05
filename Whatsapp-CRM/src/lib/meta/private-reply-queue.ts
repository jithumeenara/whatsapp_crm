/**
 * Viral-reel guard (migration 204).
 *
 * Meta allows at most 750 private replies (comment → DM) per hour per
 * Instagram account / Facebook Page. When a post goes viral, automatic
 * private replies from comment rules and automations must not be thrown at
 * Meta until it starts refusing them. Instead:
 *
 *  - `takePrivateReplyBudget` takes one unit of this hour's budget with a
 *    single conditional upsert (never more than the cap, even when two
 *    senders ask at the same moment);
 *  - when there is no budget, `enqueuePrivateReply` parks the reply in
 *    `private_reply_queue` with a priority (questions / price /
 *    registration first, then other text, emoji-only last);
 *  - `drainPrivateReplyQueue` (server.ts, every minute) sends queued
 *    replies in that order while the budget lasts, and expires anything
 *    older than Meta's 7-day private-reply window;
 *  - `spikePublicReply` gives the short "Check your DM 📩" public text, only
 *    while the spike lasts and only when the workspace set one.
 *
 * Every query is a Prisma tagged template scoped by account_id. A database
 * without migration 204 keeps working as before: the budget answers "yes",
 * the queue reports itself not ready, and nothing here throws.
 *
 * Kept free of next/server: server.ts loads this module (dynamically) for
 * the drain, and the send itself is imported only when a drain sends.
 */

import { prisma } from '@/lib/db'

export type ReplyChannel = 'instagram' | 'facebook'
export const REPLY_CHANNELS: readonly ReplyChannel[] = ['instagram', 'facebook']

/** Meta's ceiling is 750 per hour; we stop a little under it by default. */
export const META_HOURLY_LIMIT = 750
export const DEFAULT_HOURLY_CAP = 700
export const MIN_HOURLY_CAP = 50
export const SPIKE_TEXT_MAX = 300
/** Meta: a private reply is possible only within 7 days of the comment. */
export const PRIVATE_REPLY_WINDOW_DAYS = 7
/** Same limits as PRIVATE_REPLY_MAX in social-comments.ts (kept here so this module stays light). */
const TEXT_MAX: Record<ReplyChannel, number> = { instagram: 1000, facebook: 2000 }

/** A spike: this share of the hour's budget is used, or this many are waiting. */
export const SPIKE_USED_SHARE = 0.8
export const SPIKE_QUEUE_LENGTH = 50

/** Per workspace + channel per drain run, so one run stays short. */
export const DRAIN_PER_RUN = 100
/** A send that keeps failing for a reason that may pass (Meta busy, token) is tried this often. */
export const MAX_ATTEMPTS = 3
/** A drain that died mid-send leaves a claim; after this it is free again. */
const CLAIM_STALE_MS = 5 * 60_000

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export const PRIORITY = { high: 3, mid: 2, low: 1 } as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)
export const isReplyChannel = (v: unknown): v is ReplyChannel => v === 'instagram' || v === 'facebook'

/** Start of the clock hour (UTC) the budget is counted in. */
export function hourStart(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS)
}

/** The table / column is not there yet (migration 204 not applied). */
function missingSchema(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? '')
  const code = (e as { code?: unknown; meta?: { code?: unknown } } | null)?.meta?.code ?? (e as { code?: unknown } | null)?.code
  return code === '42P01' || code === '42703' || /does not exist/i.test(msg)
}

/** Plain words for the screen, never more than the column allows. */
export function plainError(raw: unknown): string {
  const s = (typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : 'Sending failed.').replace(/\s+/g, ' ').trim()
  return (s || 'Sending failed.').slice(0, 400)
}

// ── Priority ───────────────────────────────────────────────────────────────

const HIGH_INTENTS = new Set(['question', 'price', 'registration'])
const LOW_INTENTS = new Set(['spam', 'abuse'])
/** Asking words (English + a few Malayalam ones) when the AI read is off. */
const ASKING = /\?|\b(price|prices|pricing|fee|fees|cost|costs|rate|rates|charges?|how much|register|registration|join|joining|admission|enrol|enroll|apply|book|booking|details?|info|interested|link|dm|pm|pp)\b|എത്ര|ഫീസ്|വില|ചാർജ്|ഡീറ്റെയിൽസ്/i

/**
 * Who is answered first when replies have to wait:
 * a question or price / registration interest (high), other words (mid),
 * emoji-only or spam (low).
 */
export function replyPriority(c: { intent?: string | null; sentiment?: string | null; text?: string | null }): number {
  const intent = (c.intent ?? '').toLowerCase()
  const text = (c.text ?? '').trim()
  if (HIGH_INTENTS.has(intent)) return PRIORITY.high
  if (LOW_INTENTS.has(intent)) return PRIORITY.low
  // No letter and no digit in any script: emoji, stickers, punctuation.
  if (!/[\p{L}\p{N}]/u.test(text)) return PRIORITY.low
  if (ASKING.test(text)) return PRIORITY.high
  return PRIORITY.mid
}

// ── Settings ───────────────────────────────────────────────────────────────

export interface QueueSettings { hourly_cap: number; spike_public_reply: string | null }
export const DEFAULT_QUEUE_SETTINGS: QueueSettings = { hourly_cap: DEFAULT_HOURLY_CAP, spike_public_reply: null }

function clampCap(n: unknown): number {
  const v = Number(n)
  if (!Number.isFinite(v)) return DEFAULT_HOURLY_CAP
  return Math.min(META_HOURLY_LIMIT, Math.max(MIN_HOURLY_CAP, Math.round(v)))
}

export async function queueSettings(accountId: string): Promise<QueueSettings> {
  try {
    const rows = await prisma.$queryRaw<{ hourly_cap: number | null; spike_public_reply: string | null }[]>`
      SELECT hourly_cap, spike_public_reply FROM comment_settings WHERE account_id = ${accountId}::uuid`
    const r = rows[0]
    if (!r) return { ...DEFAULT_QUEUE_SETTINGS }
    const spike = typeof r.spike_public_reply === 'string' && r.spike_public_reply.trim() ? r.spike_public_reply.trim() : null
    return { hourly_cap: clampCap(r.hourly_cap ?? DEFAULT_HOURLY_CAP), spike_public_reply: spike }
  } catch {
    return { ...DEFAULT_QUEUE_SETTINGS }
  }
}

/** Saves both values (the caller merged what was sent into the current ones). */
export async function saveQueueSettings(accountId: string, s: QueueSettings): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await prisma.$executeRaw`
      INSERT INTO comment_settings (account_id, hourly_cap, spike_public_reply, updated_at)
      VALUES (${accountId}::uuid, ${clampCap(s.hourly_cap)}::int, ${s.spike_public_reply}, now())
      ON CONFLICT (account_id) DO UPDATE SET
        hourly_cap = EXCLUDED.hourly_cap, spike_public_reply = EXCLUDED.spike_public_reply, updated_at = now()`
    return { ok: true }
  } catch (e) {
    console.error('[private-reply-queue] settings not saved:', e instanceof Error ? e.message : e)
    return { ok: false, error: missingSchema(e) ? 'The reply queue is not set up on this server yet (database update 204).' : 'The settings could not be saved. Try again.' }
  }
}

// ── Budget ─────────────────────────────────────────────────────────────────

/**
 * Take one private reply from this hour's budget. True: send now.
 *
 * One statement, so it is atomic in the database: the first reply of the
 * hour inserts the row with 1; every later one adds 1 only while the count
 * is below the cap. At the cap the conflict's WHERE is false and no row is
 * written (row count 0) — so 1 000 simultaneous callers against a cap of
 * 700 get exactly 700 "yes".
 *
 * Without migration 204 the answer is "yes" (the old behaviour: Meta's own
 * limit is the only one). Any other database error answers "no", so the
 * reply waits in the queue instead of risking the cap.
 */
export async function takePrivateReplyBudget(accountId: string, channel: ReplyChannel, now: Date = new Date()): Promise<boolean> {
  if (!isUuid(accountId) || !isReplyChannel(channel)) return false
  const { hourly_cap: cap } = await queueSettings(accountId)
  try {
    const written = await prisma.$executeRaw`
      INSERT INTO private_reply_usage AS u (account_id, channel, hour_start, sent)
      VALUES (${accountId}::uuid, ${channel}, ${hourStart(now)}, 1)
      ON CONFLICT (account_id, channel, hour_start) DO UPDATE SET sent = u.sent + 1
      WHERE u.sent < ${cap}::int`
    return written > 0
  } catch (e) {
    if (missingSchema(e)) return true
    console.error('[private-reply-queue] budget check failed:', e instanceof Error ? e.message : e)
    return false
  }
}

/** Give a unit back when the reply was never sent to Meta (checked and refused here). */
export async function refundPrivateReplyBudget(accountId: string, channel: ReplyChannel, now: Date = new Date()): Promise<void> {
  await prisma.$executeRaw`
    UPDATE private_reply_usage SET sent = sent - 1
    WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND hour_start = ${hourStart(now)} AND sent > 0`.catch(() => 0)
}

export interface ChannelBudget { channel: ReplyChannel; used: number; cap: number; resets_at: string; queued: number }

/** Used / cap / reset time per channel, plus how many are waiting. For the screen. */
export async function privateReplyBudget(accountId: string, now: Date = new Date()): Promise<ChannelBudget[]> {
  const { hourly_cap: cap } = await queueSettings(accountId)
  const start = hourStart(now)
  const resets = new Date(start.getTime() + HOUR_MS).toISOString()
  const used = new Map<string, number>()
  const queued = new Map<string, number>()
  try {
    const rows = await prisma.$queryRaw<{ channel: string; sent: number }[]>`
      SELECT channel, sent FROM private_reply_usage WHERE account_id = ${accountId}::uuid AND hour_start = ${start}`
    for (const r of rows) used.set(r.channel, Number(r.sent) || 0)
    const q = await prisma.$queryRaw<{ channel: string; n: number }[]>`
      SELECT channel, COUNT(*)::int AS n FROM private_reply_queue
      WHERE account_id = ${accountId}::uuid AND status = 'queued' GROUP BY channel`
    for (const r of q) queued.set(r.channel, Number(r.n) || 0)
  } catch {
    // Not migrated: an empty budget, nothing waiting.
  }
  return REPLY_CHANNELS.map((channel) => ({ channel, used: Math.min(used.get(channel) ?? 0, cap), cap, resets_at: resets, queued: queued.get(channel) ?? 0 }))
}

// ── Spike ──────────────────────────────────────────────────────────────────

export interface SpikeState { spike: boolean; channels: Array<{ channel: ReplyChannel; spike: boolean; used: number; cap: number; queued: number }> }

/** Over 80 % of the hour's cap, or more than 50 replies waiting. */
export async function spikeState(accountId: string, now: Date = new Date()): Promise<SpikeState> {
  const budget = await privateReplyBudget(accountId, now)
  const channels = budget.map((b) => ({
    channel: b.channel, used: b.used, cap: b.cap, queued: b.queued,
    spike: b.used >= Math.ceil(b.cap * SPIKE_USED_SHARE) || b.queued > SPIKE_QUEUE_LENGTH,
  }))
  return { spike: channels.some((c) => c.spike), channels }
}

/**
 * The short public reply ("Check your DM 📩") to use instead of the rule's
 * own public reply — only during a spike, and only when the workspace set
 * one. Null otherwise: keep the normal reply. Never throws.
 */
export async function spikePublicReply(accountId: string, channel?: ReplyChannel, now: Date = new Date()): Promise<string | null> {
  try {
    const { spike_public_reply: text } = await queueSettings(accountId)
    if (!text) return null
    const s = await spikeState(accountId, now)
    const on = channel ? s.channels.some((c) => c.channel === channel && c.spike) : s.spike
    return on ? text : null
  } catch {
    return null
  }
}

// ── Queue ──────────────────────────────────────────────────────────────────

export type EnqueueResult =
  | { ok: true; queued: boolean; id: string | null; priority: number }
  | { ok: false; error: string }

/**
 * Park an automatic private reply until there is budget. The priority comes
 * from the comment itself (read with the workspace id). A second call for
 * the same comment while one is waiting changes nothing (one queued reply
 * per comment).
 */
export async function enqueuePrivateReply(input: {
  accountId: string; channel: ReplyChannel; commentId: string; text: string; userId: string
}): Promise<EnqueueResult> {
  if (!isUuid(input.accountId) || !isUuid(input.commentId) || !isUuid(input.userId)) return { ok: false, error: 'invalid id' }
  if (!isReplyChannel(input.channel)) return { ok: false, error: 'unknown channel' }
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text || text.length > TEXT_MAX[input.channel]) return { ok: false, error: 'empty or too long message' }
  try {
    const rows = await prisma.$queryRaw<{ intent: string | null; sentiment: string | null; text: string | null; channel: string }[]>`
      SELECT intent, sentiment, text, channel FROM social_comments
      WHERE id = ${input.commentId}::uuid AND account_id = ${input.accountId}::uuid`
    const c = rows[0]
    if (!c) return { ok: false, error: 'comment not found' }
    if (c.channel !== input.channel) return { ok: false, error: 'comment is on another channel' }
    const priority = replyPriority(c)
    const ins = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO private_reply_queue (account_id, channel, comment_id, text, user_id, priority)
      VALUES (${input.accountId}::uuid, ${input.channel}, ${input.commentId}::uuid, ${text}, ${input.userId}::uuid, ${priority}::int)
      ON CONFLICT (comment_id) WHERE status = 'queued' DO NOTHING
      RETURNING id::text AS id`
    return { ok: true, queued: ins.length > 0, id: ins[0]?.id ?? null, priority }
  } catch (e) {
    console.error('[private-reply-queue] not queued:', e instanceof Error ? e.message : e)
    return { ok: false, error: missingSchema(e) ? 'reply queue not set up (migration 204)' : 'could not queue the reply' }
  }
}

/** Errors decided here before anything reached Meta: final, and the budget unit is given back. */
const FINAL_BEFORE_SEND = new Set([
  'comment not found',
  'mentions cannot be answered privately',
  'private reply already sent or older than 7 days',
  'empty or too long message',
  'this person already got an automatic reply today',
  'private reply already sent',
])
/** Not final, but nothing was sent either. */
const RETRY_BEFORE_SEND = new Set(['channel not connected'])

const PLAIN: Record<string, string> = {
  'comment not found': 'The comment is no longer here.',
  'mentions cannot be answered privately': 'A mention cannot be answered by private message.',
  'private reply already sent or older than 7 days': 'Already answered privately, or older than 7 days.',
  'empty or too long message': 'The message is empty or too long.',
  'this person already got an automatic reply today': 'This person already got an automatic message today.',
  'private reply already sent': 'A private reply was already sent for this comment.',
  'channel not connected': 'The channel is not connected.',
}

interface QueueRow { id: string; account_id: string; channel: ReplyChannel; comment_id: string; text: string; user_id: string; attempts: number }

/** Claim the best waiting item of one workspace + channel, or one item by id (channel null). */
async function claimNext(accountId: string, channel: ReplyChannel | null, now: Date, onlyId?: string): Promise<QueueRow | null> {
  const stale = new Date(now.getTime() - CLAIM_STALE_MS)
  const rows = onlyId || !channel
    ? await prisma.$queryRaw<QueueRow[]>`
        UPDATE private_reply_queue SET claimed_at = ${now}, attempts = attempts + 1
        WHERE id = ${onlyId ?? ''}::uuid AND account_id = ${accountId}::uuid AND status = 'queued'
          AND (claimed_at IS NULL OR claimed_at < ${stale})
        RETURNING id::text AS id, account_id::text AS account_id, channel, comment_id::text AS comment_id, text, user_id::text AS user_id, attempts`
    : await prisma.$queryRaw<QueueRow[]>`
        UPDATE private_reply_queue SET claimed_at = ${now}, attempts = attempts + 1
        WHERE id = (
          SELECT id FROM private_reply_queue
          WHERE account_id = ${accountId}::uuid AND channel = ${channel} AND status = 'queued'
            AND (claimed_at IS NULL OR claimed_at < ${stale})
          ORDER BY priority DESC, created_at ASC
          LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id::text AS id, account_id::text AS account_id, channel, comment_id::text AS comment_id, text, user_id::text AS user_id, attempts`
  return rows[0] ?? null
}

async function unclaim(row: QueueRow): Promise<void> {
  await prisma.$executeRaw`
    UPDATE private_reply_queue SET claimed_at = NULL, attempts = GREATEST(attempts - 1, 0)
    WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid AND status = 'queued'`.catch(() => 0)
}

export type SendOutcome = 'sent' | 'failed' | 'retry' | 'no_budget'

/** Send one claimed row: take budget, send, record the result. */
async function sendClaimed(row: QueueRow, now: Date): Promise<{ outcome: SendOutcome; error?: string }> {
  if (!(await takePrivateReplyBudget(row.account_id, row.channel, now))) {
    await unclaim(row)
    return { outcome: 'no_budget' }
  }
  let result: { ok: true } | { ok: false; error: string }
  try {
    const { automatedPrivateReply } = await import('@/lib/meta/social-comments')
    result = await automatedPrivateReply({ accountId: row.account_id, socialCommentId: row.comment_id, text: row.text, userId: row.user_id, skipBudget: true })
  } catch (e) {
    console.error('[private-reply-queue] send threw:', e instanceof Error ? e.message : e)
    result = { ok: false, error: 'Sending failed. It will be tried again.' }
  }
  if (result.ok) {
    await prisma.$executeRaw`
      UPDATE private_reply_queue SET status = 'sent', sent_at = ${now}, claimed_at = NULL, last_error = NULL
      WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid`.catch(() => 0)
    return { outcome: 'sent' }
  }
  const raw = result.error
  const final = FINAL_BEFORE_SEND.has(raw)
  if (final || RETRY_BEFORE_SEND.has(raw)) await refundPrivateReplyBudget(row.account_id, row.channel, now)
  const message = plainError(PLAIN[raw] ?? raw)
  if (final || row.attempts >= MAX_ATTEMPTS) {
    await prisma.$executeRaw`
      UPDATE private_reply_queue SET status = 'failed', claimed_at = NULL, last_error = ${message}
      WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid`.catch(() => 0)
    return { outcome: 'failed', error: message }
  }
  await prisma.$executeRaw`
    UPDATE private_reply_queue SET claimed_at = NULL, last_error = ${message}
    WHERE id = ${row.id}::uuid AND account_id = ${row.account_id}::uuid`.catch(() => 0)
  return { outcome: 'retry', error: message }
}

/** Mark waiting replies past Meta's 7-day window as expired. Returns how many. */
export async function expireOldPrivateReplies(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PRIVATE_REPLY_WINDOW_DAYS * DAY_MS)
  const msg = `Older than ${PRIVATE_REPLY_WINDOW_DAYS} days: Meta no longer allows a private reply.`
  return prisma.$executeRaw`
    UPDATE private_reply_queue q SET status = 'expired', claimed_at = NULL, last_error = ${msg}
    WHERE q.status = 'queued' AND (
      q.created_at < ${cutoff}
      OR EXISTS (SELECT 1 FROM social_comments c WHERE c.id = q.comment_id AND c.account_id = q.account_id AND c.commented_at < ${cutoff})
    )`
}

export interface DrainSummary { sent: number; failed: number; expired: number; waiting_for_budget: number }

/**
 * The every-minute job. Expires what is too old, then, per workspace and
 * channel with waiting replies, sends the best first while the hour's
 * budget lasts (at most DRAIN_PER_RUN per run). Never throws.
 */
export async function drainPrivateReplyQueue(now: Date = new Date()): Promise<DrainSummary> {
  const summary: DrainSummary = { sent: 0, failed: 0, expired: 0, waiting_for_budget: 0 }
  try {
    summary.expired = await expireOldPrivateReplies(now)
    const groups = await prisma.$queryRaw<{ account_id: string; channel: ReplyChannel }[]>`
      SELECT DISTINCT account_id::text AS account_id, channel FROM private_reply_queue WHERE status = 'queued' LIMIT 500`
    for (const g of groups) {
      if (!isReplyChannel(g.channel)) continue
      for (let i = 0; i < DRAIN_PER_RUN; i++) {
        let row: QueueRow | null
        try {
          row = await claimNext(g.account_id, g.channel, now)
        } catch (e) {
          console.error('[private-reply-queue] claim failed:', e instanceof Error ? e.message : e)
          break
        }
        if (!row) break
        const r = await sendClaimed(row, now)
        if (r.outcome === 'no_budget') { summary.waiting_for_budget++; break }
        if (r.outcome === 'sent') summary.sent++
        else if (r.outcome === 'failed') summary.failed++
        else break // Meta or the connection is failing right now: try again next minute.
      }
    }
  } catch (e) {
    if (!missingSchema(e)) console.error('[private-reply-queue] drain failed:', e instanceof Error ? e.message : e)
  }
  return summary
}

/**
 * "Send now" from the screen: the same path as the drain, for one item.
 * Still inside the hour's budget.
 */
export async function sendQueuedNow(accountId: string, id: string, now: Date = new Date()): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'no_budget' | 'failed'; error: string }> {
  try {
    if (!isUuid(id)) return { ok: false, reason: 'not_found', error: 'This reply is no longer waiting.' }
    const row = await claimNext(accountId, null, now, id)
    if (!row) return { ok: false, reason: 'not_found', error: 'This reply is no longer waiting (sent, cancelled, or being sent right now).' }
    const r = await sendClaimed(row, now)
    if (r.outcome === 'sent') return { ok: true }
    if (r.outcome === 'no_budget') return { ok: false, reason: 'no_budget', error: "This hour's private reply limit is used up. It stays in the queue and goes out when the limit resets." }
    return { ok: false, reason: 'failed', error: r.error ?? 'Sending failed.' }
  } catch (e) {
    console.error('[private-reply-queue] send now failed:', e instanceof Error ? e.message : e)
    return { ok: false, reason: 'failed', error: missingSchema(e) ? 'The reply queue is not set up on this server yet.' : 'Sending failed. Try again.' }
  }
}

/** Cancel one waiting reply (only while it is still waiting and not being sent). */
export async function cancelQueued(accountId: string, id: string, now: Date = new Date()): Promise<boolean> {
  if (!isUuid(accountId) || !isUuid(id)) return false
  const stale = new Date(now.getTime() - CLAIM_STALE_MS)
  try {
    const n = await prisma.$executeRaw`
      UPDATE private_reply_queue SET status = 'cancelled', claimed_at = NULL
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND status = 'queued'
        AND (claimed_at IS NULL OR claimed_at < ${stale})`
    return n > 0
  } catch {
    return false
  }
}

export interface QueueItem {
  id: string; channel: ReplyChannel; status: string; priority: number; attempts: number
  last_error: string | null; created_at: string; sent_at: string | null
  from_name: string | null; comment_preview: string; reply_preview: string
}

const preview = (s: string | null | undefined, n = 140) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** The top 100 waiting (best first) and the last 50 finished, for the screen. */
export async function listQueue(accountId: string): Promise<{ ready: boolean; queued: QueueItem[]; recent: QueueItem[] }> {
  type Row = {
    id: string; channel: ReplyChannel; status: string; priority: number; attempts: number; last_error: string | null
    created_at: Date; sent_at: Date | null; from_name: string | null; from_username: string | null; comment_text: string | null; text: string
  }
  const map = (r: Row): QueueItem => ({
    id: r.id, channel: r.channel, status: r.status, priority: Number(r.priority), attempts: Number(r.attempts),
    last_error: r.last_error, created_at: new Date(r.created_at).toISOString(), sent_at: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    from_name: r.from_name?.trim() || (r.from_username ? `@${r.from_username}` : null),
    comment_preview: preview(r.comment_text), reply_preview: preview(r.text),
  })
  try {
    const queued = await prisma.$queryRaw<Row[]>`
      SELECT q.id::text AS id, q.channel, q.status, q.priority, q.attempts, q.last_error, q.created_at, q.sent_at,
             c.from_name, c.from_username, c.text AS comment_text, q.text
      FROM private_reply_queue q
      LEFT JOIN social_comments c ON c.id = q.comment_id AND c.account_id = q.account_id
      WHERE q.account_id = ${accountId}::uuid AND q.status = 'queued'
      ORDER BY q.priority DESC, q.created_at ASC
      LIMIT 100`
    const recent = await prisma.$queryRaw<Row[]>`
      SELECT q.id::text AS id, q.channel, q.status, q.priority, q.attempts, q.last_error, q.created_at, q.sent_at,
             c.from_name, c.from_username, c.text AS comment_text, q.text
      FROM private_reply_queue q
      LEFT JOIN social_comments c ON c.id = q.comment_id AND c.account_id = q.account_id
      WHERE q.account_id = ${accountId}::uuid AND q.status IN ('sent', 'failed')
      ORDER BY COALESCE(q.sent_at, q.created_at) DESC
      LIMIT 50`
    return { ready: true, queued: queued.map(map), recent: recent.map(map) }
  } catch (e) {
    if (!missingSchema(e)) console.error('[private-reply-queue] list failed:', e instanceof Error ? e.message : e)
    return { ready: false, queued: [], recent: [] }
  }
}

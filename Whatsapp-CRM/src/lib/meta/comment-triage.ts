/**
 * Comments triage helpers (docs/plans/comments-inbox-plan.md, migration 184):
 * the "someone is replying" lock, first-response time for the SLA,
 * assignment, settings and saved replies. All raw SQL is Prisma tagged
 * templates and always scoped by account. A database without migration
 * 184 keeps working: every helper here fails soft.
 */

import { prisma } from '@/lib/db'

/** A lock older than this is free again (the composer heartbeats every 30 s). */
export const CLAIM_TTL_MS = 120_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

/**
 * Take (or keep) the lock on a comment. Conditional update: only when free,
 * stale or already ours — two people pressing reply at once get one winner.
 * Returns the holder's id when someone else has it, or null when it is ours.
 */
export async function claimComment(accountId: string, id: string, userId: string): Promise<{ ok: true } | { ok: false; holder: string | null }> {
  try {
    const stale = new Date(Date.now() - CLAIM_TTL_MS)
    const n = await prisma.$executeRaw`
      UPDATE social_comments SET claimed_by = ${userId}::uuid, claimed_at = now()
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid
        AND (claimed_by IS NULL OR claimed_by = ${userId}::uuid OR claimed_at < ${stale})`
    if (n > 0) return { ok: true }
    const rows = await prisma.$queryRaw<{ claimed_by: string | null }[]>`
      SELECT claimed_by::text AS claimed_by FROM social_comments WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid`
    return { ok: false, holder: rows[0]?.claimed_by ?? null }
  } catch {
    // No migration 184: no lock, nobody blocked.
    return { ok: true }
  }
}

export async function releaseComment(accountId: string, id: string, userId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE social_comments SET claimed_by = NULL, claimed_at = NULL
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid AND claimed_by = ${userId}::uuid`.catch(() => 0)
}

/** Someone else holds a live lock: their user id; otherwise null. */
export async function lockedByOther(accountId: string, id: string, userId: string): Promise<string | null> {
  try {
    const rows = await prisma.$queryRaw<{ claimed_by: string | null }[]>`
      SELECT claimed_by::text AS claimed_by FROM social_comments
      WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid
        AND claimed_by IS NOT NULL AND claimed_by <> ${userId}::uuid AND claimed_at > ${new Date(Date.now() - CLAIM_TTL_MS)}`
    return rows[0]?.claimed_by ?? null
  } catch {
    return null
  }
}

/** The first public or private reply stops the SLA clock (once). Also frees the lock. */
export async function stampFirstResponse(accountId: string, id: string, userId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE social_comments SET
      first_response_at = COALESCE(first_response_at, now()),
      first_response_by = COALESCE(first_response_by, ${userId}::uuid),
      claimed_by = NULL, claimed_at = NULL
    WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid`.catch(() => 0)
}

export async function displayName(accountId: string, userId: string | null): Promise<string | null> {
  if (!userId || !isUuid(userId)) return null
  const p = await prisma.profile.findFirst({ where: { user_id: userId, account_id: accountId }, select: { full_name: true } }).catch(() => null)
  return p?.full_name?.trim() || 'A teammate'
}

// ── Settings ─────────────────────────────────────────────────────────────

export interface CommentSettings { sla_minutes: number; ai_read: boolean; shortcuts: boolean }
export const DEFAULT_COMMENT_SETTINGS: CommentSettings = { sla_minutes: 120, ai_read: false, shortcuts: true }

export async function commentSettings(accountId: string): Promise<CommentSettings> {
  try {
    const rows = await prisma.$queryRaw<CommentSettings[]>`
      SELECT sla_minutes, ai_read, shortcuts FROM comment_settings WHERE account_id = ${accountId}::uuid`
    const r = rows[0]
    return r ? { sla_minutes: Number(r.sla_minutes) || 120, ai_read: r.ai_read === true, shortcuts: r.shortcuts !== false } : DEFAULT_COMMENT_SETTINGS
  } catch {
    return DEFAULT_COMMENT_SETTINGS
  }
}

export async function saveCommentSettings(accountId: string, s: CommentSettings): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO comment_settings (account_id, sla_minutes, ai_read, shortcuts, updated_at)
    VALUES (${accountId}::uuid, ${s.sla_minutes}::int, ${s.ai_read}, ${s.shortcuts}, now())
    ON CONFLICT (account_id) DO UPDATE SET sla_minutes = EXCLUDED.sla_minutes, ai_read = EXCLUDED.ai_read, shortcuts = EXCLUDED.shortcuts, updated_at = now()`
}

// ── Saved replies ────────────────────────────────────────────────────────

export interface SavedReply { id: string; title: string; body: string; personal: boolean }

export const SAVED_REPLY_TITLE_MAX = 40
export const SAVED_REPLY_BODY_MAX = 1000

/** The workspace's shared replies plus this person's own. Starter set when there are none. */
export async function savedReplies(accountId: string, userId: string): Promise<SavedReply[]> {
  try {
    const rows = await prisma.$queryRaw<{ id: string; title: string; body: string; owner_id: string | null }[]>`
      SELECT id::text AS id, title, body, owner_id::text AS owner_id FROM saved_replies
      WHERE account_id = ${accountId}::uuid AND (owner_id IS NULL OR owner_id = ${userId}::uuid)
      ORDER BY owner_id NULLS FIRST, position, created_at LIMIT 100`
    return rows.map((r) => ({ id: r.id, title: r.title, body: r.body, personal: r.owner_id !== null }))
  } catch {
    return []
  }
}

/** Plain text: control and direction characters out, trimmed, capped. */
export function cleanPlain(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const t = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim()
  return t ? t.slice(0, max) : null
}

import { NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { channelAuth, ensureSocialCommentsTable, fillPostDetails, privateReplyOpen, safeImageUrl, safePermalink } from '@/lib/meta/social-comments'
import { CLAIM_TTL_MS } from '@/lib/meta/comment-triage'

// Posts whose picture was asked for lately (per process): never more than
// once per 30 minutes per post, whatever the screen's refresh rate.
const backfillTried = new Map<string, number>()
const BACKFILL_GAP_MS = 30 * 60_000

/**
 * GET /api/social/comments — the Comments screen's list for the caller's
 * own workspace (docs/plans/comments-inbox-plan.md).
 *
 *   status  = open (to answer) | done | hidden | all
 *   channel = instagram | facebook
 *   filter  = questions | ads | mine | unassigned
 *   q       = text, name, @username or post caption (2–100 characters)
 *   sort    = newest | oldest (oldest waiting first)
 *   offset  = paging, 50 at a time
 *
 * Also returns the counts for the tabs and channel chips. Only what the
 * screen shows — no tokens, no Meta ids beyond what is needed. A server
 * without migration 184 gets the same list without the triage fields.
 */

type Row = {
  id: string; channel: 'instagram' | 'facebook'; parent_id: string | null; post_id: string | null; post_caption: string | null; post_permalink: string | null
  from_name: string | null; contact_id: string | null; text: string | null; commented_at: Date; is_hidden: boolean
  deleted_at: Date | null; status: string; private_reply_at: Date | null; replies: unknown; kind: string
  // migration 184 (absent on the fallback query)
  from_username?: string | null; is_ad?: boolean; post_media_url?: string | null; post_like_count?: number | null; post_comments_count?: number | null
  sentiment?: string | null; intent?: string | null; lang?: string | null; ai_confidence?: number | null; ai_reason?: string | null
  assigned_to?: string | null; assigned_name?: string | null; claimed_by?: string | null; claimed_name?: string | null; claimed_at?: Date | null
  first_response_at?: Date | null; labels?: string[] | null; hidden_by_rule?: string | null
}

const PAGE = 50

export async function GET(req: Request) {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    const q = new URL(req.url).searchParams
    const statusRaw = q.get('status') ?? 'open'
    const status = ['done', 'hidden', 'all'].includes(statusRaw) ? statusRaw : 'open'
    const channelRaw = q.get('channel')
    const channel = channelRaw === 'instagram' || channelRaw === 'facebook' ? channelRaw : null
    const filterRaw = q.get('filter')
    const filter = ['questions', 'ads', 'mine', 'unassigned'].includes(filterRaw ?? '') ? filterRaw : null
    const search = (q.get('q') ?? '').trim().slice(0, 100)
    const like = search.length >= 2 ? `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null
    const oldest = q.get('sort') === 'oldest'
    const offset = Math.min(Math.max(0, Math.floor(Number(q.get('offset')) || 0)), 5000)

    await ensureSocialCommentsTable()

    const statusSql = status === 'all' ? Prisma.sql`TRUE`
      : status === 'hidden' ? Prisma.sql`c.is_hidden = true`
      : Prisma.sql`c.status = ${status} AND c.is_hidden = false`
    const base = Prisma.sql`c.account_id = ${ctx.accountId}::uuid AND c.deleted_at IS NULL
      AND (${channel}::text IS NULL OR c.channel = ${channel})
      AND (${like}::text IS NULL OR c.text ILIKE ${like} OR c.from_name ILIKE ${like} OR c.post_caption ILIKE ${like})`
    const order = oldest ? Prisma.sql`c.commented_at ASC` : Prisma.sql`c.commented_at DESC`

    let rows: Row[]
    let rich = true
    try {
      const filterSql = filter === 'questions' ? Prisma.sql`(c.intent = 'question' OR c.text LIKE '%?%')`
        : filter === 'ads' ? Prisma.sql`c.is_ad = true`
        : filter === 'mine' ? Prisma.sql`c.assigned_to = ${ctx.userId}::uuid`
        : filter === 'unassigned' ? Prisma.sql`c.assigned_to IS NULL`
        : Prisma.sql`TRUE`
      rows = await prisma.$queryRaw<Row[]>`
        SELECT c.id::text AS id, c.channel, c.parent_id, c.post_id, c.post_caption, c.post_permalink, c.from_name, c.contact_id::text AS contact_id,
               c.text, c.commented_at, c.is_hidden, c.deleted_at, c.status, c.private_reply_at, c.replies, COALESCE(c.kind, 'comment') AS kind,
               c.from_username, c.is_ad, c.post_media_url, c.post_like_count, c.post_comments_count,
               c.sentiment, c.intent, c.lang, c.ai_confidence, c.ai_reason,
               c.assigned_to::text AS assigned_to, pa.full_name AS assigned_name,
               c.claimed_by::text AS claimed_by, pc.full_name AS claimed_name, c.claimed_at,
               c.first_response_at, c.labels, r.name AS hidden_by_rule
        FROM social_comments c
        LEFT JOIN profiles pa ON pa.user_id = c.assigned_to AND pa.account_id = c.account_id
        LEFT JOIN profiles pc ON pc.user_id = c.claimed_by AND pc.account_id = c.account_id
        LEFT JOIN comment_rules r ON r.id = c.hidden_by_rule_id AND r.account_id = c.account_id
        WHERE ${base} AND ${statusSql} AND ${filterSql}
        ORDER BY ${order}
        LIMIT ${PAGE + 1} OFFSET ${offset}`
    } catch (err) {
      console.warn('[comments] triage fields unavailable (migration 184?):', err instanceof Error ? err.message : err)
      rich = false
      rows = await prisma.$queryRaw<Row[]>`
        SELECT c.id::text AS id, c.channel, c.parent_id, c.post_id, c.post_caption, c.post_permalink, c.from_name, c.contact_id::text AS contact_id,
               c.text, c.commented_at, c.is_hidden, c.deleted_at, c.status, c.private_reply_at, c.replies, COALESCE(c.kind, 'comment') AS kind
        FROM social_comments c
        WHERE ${base} AND ${statusSql}
        ORDER BY ${order}
        LIMIT ${PAGE + 1} OFFSET ${offset}`
    }

    // Counts for the tabs and the channel chips (same search, any filter).
    const countRows = await prisma.$queryRaw<Array<Record<string, number>>>`
      SELECT
        count(*) FILTER (WHERE c.status = 'open' AND c.is_hidden = false)::int AS open,
        count(*) FILTER (WHERE c.status = 'done' AND c.is_hidden = false)::int AS done,
        count(*) FILTER (WHERE c.is_hidden = true)::int AS hidden,
        count(*)::int AS all
      FROM social_comments c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.deleted_at IS NULL
        AND (${like}::text IS NULL OR c.text ILIKE ${like} OR c.from_name ILIKE ${like} OR c.post_caption ILIKE ${like})`.catch(() => [])
    // Channel chips count the chosen tab (they used to count only "To answer").
    const channelRows = await prisma.$queryRaw<Array<{ instagram: number; facebook: number }>>`
      SELECT count(*) FILTER (WHERE c.channel = 'instagram')::int AS instagram,
             count(*) FILTER (WHERE c.channel = 'facebook')::int AS facebook
      FROM social_comments c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.deleted_at IS NULL AND ${statusSql}
        AND (${like}::text IS NULL OR c.text ILIKE ${like} OR c.from_name ILIKE ${like} OR c.post_caption ILIKE ${like})`.catch(() => [])

    // Posts on this page with no picture yet (comments from before migration
    // 184, or a fetch that failed): fill a few in the background so the
    // next load shows their thumbnails. At most 8 posts per load.
    if (rich) {
      const missing = new Map<string, 'instagram' | 'facebook'>()
      const nowMs = Date.now()
      for (const [k, at] of backfillTried) if (nowMs - at > BACKFILL_GAP_MS) backfillTried.delete(k)
      for (const r of rows) {
        // A mention is someone else's post: our token cannot read it.
        if (!r.post_id || r.post_media_url || r.kind === 'mention' || missing.size >= 8) continue
        const k = `${ctx.accountId}:${r.channel}:${r.post_id}`
        if (backfillTried.has(k)) continue
        backfillTried.set(k, nowMs)
        missing.set(r.post_id, r.channel)
      }
      if (missing.size > 0) {
        void (async () => {
          const auths = new Map<string, string | null>()
          for (const [postId, ch] of missing) {
            if (!auths.has(ch)) auths.set(ch, (await channelAuth(ctx.accountId, ch).catch(() => null))?.token ?? null)
            const token = auths.get(ch)
            if (token) await fillPostDetails(ctx.accountId, ch, postId, token).catch(() => {})
          }
        })()
      }
    }

    const now = new Date()
    const liveLock = new Date(now.getTime() - CLAIM_TTL_MS)
    const page = rows.slice(0, PAGE)
    return NextResponse.json({
      rich,
      counts: countRows[0] ? { ...countRows[0], instagram: channelRows[0]?.instagram ?? 0, facebook: channelRows[0]?.facebook ?? 0 } : null,
      comments: page.map((r) => ({
        id: r.id,
        channel: r.channel,
        kind: r.kind === 'mention' ? 'mention' : 'comment',
        is_reply: Boolean(r.parent_id),
        post_id: r.post_id,
        post_caption: r.post_caption,
        post_link: safePermalink(r.post_permalink),
        post_media_url: safeImageUrl(r.post_media_url ?? null),
        post_likes: r.post_like_count ?? null,
        post_comments: r.post_comments_count ?? null,
        from_name: r.from_name,
        from_username: r.from_username ?? null,
        contact_id: r.contact_id,
        text: r.text,
        commented_at: r.commented_at,
        is_hidden: r.is_hidden,
        hidden_by_rule: r.hidden_by_rule ?? null,
        status: r.status,
        is_ad: r.is_ad === true,
        sentiment: r.sentiment ?? null,
        intent: r.intent ?? null,
        lang: r.lang ?? null,
        ai_confidence: typeof r.ai_confidence === 'number' ? r.ai_confidence : null,
        ai_reason: r.ai_reason ?? null,
        assigned_to: r.assigned_to ?? null,
        assigned_name: r.assigned_name ?? null,
        // Only a live lock by someone else is shown.
        replying_name: r.claimed_by && r.claimed_by !== ctx.userId && r.claimed_at && r.claimed_at > liveLock ? (r.claimed_name ?? 'A teammate') : null,
        first_response_at: r.first_response_at ?? null,
        labels: Array.isArray(r.labels) ? r.labels.slice(0, 10) : [],
        private_replied: Boolean(r.private_reply_at),
        can_private_reply: r.kind !== 'mention' && privateReplyOpen(r, now),
        replies: (Array.isArray(r.replies) ? r.replies : []).slice(-20).map((x) => {
          const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>
          return { text: typeof o.text === 'string' ? o.text : '', at: typeof o.at === 'string' ? o.at : null, by: typeof o.by === 'string' ? o.by : null }
        }),
      })),
      next_offset: rows.length > PAGE ? offset + PAGE : null,
      // Kept for the old screen: the oldest shown comment's time.
      next_before: rows.length > PAGE ? page[page.length - 1]?.commented_at ?? null : null,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

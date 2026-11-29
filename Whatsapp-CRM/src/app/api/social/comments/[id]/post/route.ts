import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { channelAuth, loadComment, safeImageUrl, safePermalink } from '@/lib/meta/social-comments'
import { graphHost } from '@/lib/meta/social-messaging'
import { checkRateLimit } from '@/lib/rate-limit'

/**
 * GET /api/social/comments/[id]/post — the post this comment is on, live
 * from Meta, for the right-hand "Post" card: picture, caption, when, and
 * real numbers — likes, comments, shares, views, saves, reach. A number
 * Meta did not give is null (shown as "—"), never a made-up 0. Cached 15
 * minutes per post. This workspace's comments only; no token returned.
 *
 * Instagram: media fields + /insights (views, reach, saved, shares —
 * impressions was removed in 2025). Facebook: reactions / comments /
 * shares summaries + post_media_view (post_impressions* were removed).
 */
export const dynamic = 'force-dynamic'

type Stats = {
  picture: string | null; caption: string | null; permalink: string | null; posted_at: string | null; media_type: string | null
  likes: number | null; comments: number | null; shares: number | null; views: number | null; saves: number | null; reach: number | null
}
const cache = new Map<string, { at: number; value: Stats }>()
const TTL = 15 * 60_000
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

async function get(url: string, token: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(7000) })
    const d = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return res.ok && d && !d.error ? d : null
  } catch { return null }
}

function insightValue(data: unknown, name: string): number | null {
  if (!Array.isArray(data)) return null
  const m = (data as Array<{ name?: string; value?: unknown; values?: Array<{ value?: unknown }>; total_value?: { value?: unknown } }>).find((x) => x.name === name)
  if (!m) return null
  return num(m.value) ?? num(m.total_value?.value) ?? num(m.values?.[0]?.value)
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    if (!checkRateLimit(`comment-post:${ctx.userId}`, { limit: 60, windowMs: 60_000 }).success) {
      return NextResponse.json({ error: 'Too many requests. Try again in a minute.' }, { status: 429 })
    }
    const { id } = await params
    const c = await loadComment(ctx.accountId, id)
    if (!c?.post_id) return NextResponse.json({ error: 'No post for this comment.' }, { status: 404 })
    const key = `${ctx.accountId}:${c.channel}:${c.post_id}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < TTL) return NextResponse.json(hit.value)

    const auth = await channelAuth(ctx.accountId, c.channel)
    if (!auth) return NextResponse.json({ error: `${c.channel === 'instagram' ? 'Instagram' : 'Facebook'} is not connected.` }, { status: 400 })
    const host = graphHost(c.channel, auth.token)
    const out: Stats = { picture: null, caption: null, permalink: null, posted_at: null, media_type: null, likes: null, comments: null, shares: null, views: null, saves: null, reach: null }

    if (c.channel === 'instagram') {
      const m = await get(`${host}/${c.post_id}?fields=caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count`, auth.token)
      if (m) {
        out.picture = safeImageUrl(m.media_type === 'VIDEO' ? (m.thumbnail_url ?? m.media_url) : (m.media_url ?? m.thumbnail_url))
        out.caption = typeof m.caption === 'string' ? m.caption.slice(0, 1000) : null
        out.permalink = safePermalink(m.permalink)
        out.posted_at = typeof m.timestamp === 'string' ? m.timestamp : null
        out.media_type = typeof m.media_type === 'string' ? m.media_type : null
        out.likes = num(m.like_count)
        out.comments = num(m.comments_count)
      }
      // One rejected metric fails the whole call: try the full set, then a smaller one.
      const full = await get(`${host}/${c.post_id}/insights?metric=views,reach,saved,shares`, auth.token)
      const ins = full ?? (await get(`${host}/${c.post_id}/insights?metric=reach,saved`, auth.token))
      if (ins) {
        out.views = insightValue(ins.data, 'views')
        out.reach = insightValue(ins.data, 'reach')
        out.saves = insightValue(ins.data, 'saved')
        out.shares = insightValue(ins.data, 'shares')
      }
    } else {
      const p = await get(`${host}/${c.post_id}?fields=message,full_picture,permalink_url,created_time,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)`, auth.token)
      if (p) {
        out.picture = safeImageUrl(p.full_picture)
        out.caption = typeof p.message === 'string' ? p.message.slice(0, 1000) : null
        out.permalink = safePermalink(p.permalink_url)
        out.posted_at = typeof p.created_time === 'string' ? p.created_time : null
        out.likes = num((p.reactions as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count)
        out.comments = num((p.comments as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count)
        // Facebook leaves "shares" out when nobody shared: that is a real 0.
        out.shares = num((p.shares as { count?: unknown } | undefined)?.count) ?? 0
      }
      const ins = await get(`${host}/${c.post_id}/insights?metric=post_media_view,post_total_media_view_unique`, auth.token)
      if (ins) {
        out.views = insightValue(ins.data, 'post_media_view')
        out.reach = insightValue(ins.data, 'post_total_media_view_unique')
      }
    }
    // Keep the cache small on a long-running server: drop stale entries, cap the size.
    if (cache.size > 2000) { const t = Date.now(); for (const [k, v] of cache) if (t - v.at >= TTL || cache.size > 2000) cache.delete(k) }
    cache.set(key, { at: Date.now(), value: out })
    return NextResponse.json(out)
  } catch (err) {
    return toErrorResponse(err)
  }
}

import { NextResponse } from 'next/server'
import { requirePageAccess, toErrorResponse } from '@/lib/auth/account'
import { prisma } from '@/lib/db'
import { channelAuth, loadComment } from '@/lib/meta/social-comments'
import { socialProfile, type SocialProfile } from '@/lib/meta/social-profile'
import { isFacebookToken } from '@/lib/meta/social-messaging'
import { GRAPH_API_VERSION } from '@/lib/meta/versions'
import { checkRateLimit } from '@/lib/rate-limit'

/**
 * GET /api/social/comments/[id]/commenter — what can honestly be shown
 * about the person who wrote this comment:
 *  - a contact who messaged us: the Instagram / Messenger profile Meta
 *    shares after a message (picture, @username, followers, verified,
 *    who follows whom) — lib/meta/social-profile.ts;
 *  - an Instagram business or creator account (not a personal one):
 *    Business Discovery by @username — public followers, posts count,
 *    picture and bio (Facebook-Login connections only);
 *  - always: how often they commented on our posts, and since when.
 * Meta never shares a personal commenter's picture or followers before
 * they message the business; the screen says so. This workspace's
 * comments only; no token is returned. Read-only (no audit entry).
 */
export const dynamic = 'force-dynamic'

const USERNAME = /^[A-Za-z0-9._]{1,40}$/
const discoveryCache = new Map<string, { at: number; value: Record<string, unknown> | null }>()
const TTL = 6 * 3600_000

async function businessDiscovery(igAccountId: string, username: string, token: string): Promise<Record<string, unknown> | null> {
  const key = `${igAccountId}:${username.toLowerCase()}`
  const hit = discoveryCache.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.value
  let value: Record<string, unknown> | null = null
  try {
    // https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/business-discovery
    const fields = `business_discovery.username(${username}){username,name,biography,profile_picture_url,followers_count,media_count}`
    const res = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${igAccountId}?fields=${encodeURIComponent(fields)}`, {
      headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(6000),
    })
    const data = (await res.json().catch(() => ({}))) as { business_discovery?: Record<string, unknown>; error?: unknown }
    value = res.ok && data.business_discovery ? data.business_discovery : null
  } catch {
    value = null
  }
  // Keep the cache small on a long-running server: drop stale entries, cap the size.
  if (discoveryCache.size > 2000) { const t = Date.now(); for (const [k, v] of discoveryCache) if (t - v.at >= TTL || discoveryCache.size > 2000) discoveryCache.delete(k) }
  discoveryCache.set(key, { at: Date.now(), value })
  return value
}

const pic = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2000) return null
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && /(^|\.)(fbcdn\.net|cdninstagram\.com|fbsbx\.com|facebook\.com)$/.test(u.hostname) ? u.toString() : null
  } catch { return null }
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requirePageAccess('/comments', 'viewer')
    if (!checkRateLimit(`commenter:${ctx.userId}`, { limit: 60, windowMs: 60_000 }).success) {
      return NextResponse.json({ error: 'Too many requests. Try again in a minute.' }, { status: 429 })
    }
    const { id } = await params
    const c = await loadComment(ctx.accountId, id)
    if (!c) return NextResponse.json({ error: 'Comment not found.' }, { status: 404 })

    // Their history with us: comments on our posts, first and last.
    const hist = c.from_id
      ? await prisma.$queryRaw<Array<{ n: number; first_at: Date | null; last_at: Date | null; username: string | null; contact_id: string | null }>>`
          SELECT count(*)::int AS n, min(commented_at) AS first_at, max(commented_at) AS last_at,
                 max(from_username) AS username, max(contact_id::text) AS contact_id
          FROM social_comments
          WHERE account_id = ${ctx.accountId}::uuid AND channel = ${c.channel} AND from_id = ${c.from_id} AND deleted_at IS NULL`.catch(() => [])
      : []
    const h = hist[0]

    let profile: SocialProfile | null = null
    let source: 'messaged' | 'business_account' | 'none' = 'none'
    let bio: string | null = null
    let posts: number | null = null
    const contactId = h?.contact_id ?? null
    const auth = await channelAuth(ctx.accountId, c.channel).catch(() => null)
    if (auth && contactId) {
      const contact = await prisma.contact.findFirst({ where: { id: contactId, account_id: ctx.accountId }, select: { instagram_id: true, facebook_id: true } })
      const personId = c.channel === 'instagram' ? contact?.instagram_id : contact?.facebook_id
      if (personId) {
        const p = await socialProfile(c.channel, personId, auth.token)
        if (!p.unavailable) { profile = p; source = 'messaged' }
      }
    }
    const username = h?.username && USERNAME.test(h.username) ? h.username : null
    if (!profile && c.channel === 'instagram' && username && auth?.igAccountId && isFacebookToken(auth.token)) {
      const bd = await businessDiscovery(auth.igAccountId, username, auth.token)
      if (bd) {
        source = 'business_account'
        bio = typeof bd.biography === 'string' ? bd.biography.slice(0, 300) : null
        posts = typeof bd.media_count === 'number' ? bd.media_count : null
        profile = {
          channel: 'instagram', name: typeof bd.name === 'string' ? bd.name.slice(0, 120) : null, username,
          picture: pic(bd.profile_picture_url), followers: typeof bd.followers_count === 'number' ? bd.followers_count : null,
          follows_you: null, you_follow: null, verified: null, unavailable: false,
        }
      }
    }

    return NextResponse.json({
      source,
      profile,
      bio,
      posts,
      comments_on_our_posts: h?.n ?? 0,
      first_comment_at: h?.first_at ?? null,
      last_comment_at: h?.last_at ?? null,
      contact_id: contactId,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

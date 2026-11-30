import { NextResponse } from "next/server"
import { explainMetaError, graphHost } from "@/lib/meta/social-messaging"
import { requirePageAccess, toErrorResponse } from "@/lib/auth/account"
import { openStoredSecret } from "@/lib/whatsapp/encryption"
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit"
import { safeImageUrl, safePermalink } from "@/lib/meta/social-comments"
import { safeHref } from "@/lib/utils"
import {
  combinedCount, graphGet, igPostInsights, igReposts, loadPostAds, nextPageUrl, num, publicAd,
  TtlCache, type AdOnlyPost, type PostAd,
} from "@/lib/meta/post-stats"

/**
 * GET /api/social/instagram[?refresh=1]
 *
 * The Instagram tab: profile + recent posts with real numbers from Meta —
 * likes and comments from the media list; views, reach, saves, shares and
 * total interactions from each post's insights (newest 50 posts); and, when
 * an ad account is connected, which posts were promoted with their spend,
 * reach, clicks and impressions. A number Meta did not give is null (shown
 * as "—"), never a made-up 0. Owner only, with Social access; this
 * workspace's own connection; the token travels in a header and is never
 * returned. Cached 10 minutes per workspace; ?refresh=1 skips a cache older
 * than a minute.
 */
export const dynamic = "force-dynamic"

const NUMERIC = /^\d{1,30}$/
const INSIGHT_POSTS = 50
const CONCURRENCY = 10

export interface IgPost {
  id: string
  caption: string | null
  media_type: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM" | null
  product_type: string | null
  picture: string | null
  permalink: string | null
  timestamp: string | null
  likes: number | null
  /** Of `likes`, how many came from the boosted copy (Instagram Login), else null. */
  likes_from_ad: number | null
  comments: number | null
  comments_from_ad: number | null
  reposts: number | null
  shares: number | null
  saves: number | null
  views: number | null
  reach: number | null
  total_interactions: number | null
  insights: boolean
  ad: PostAd | null
}

export interface IgResponse {
  profile: {
    id: string; username: string; name: string | null; biography: string | null
    followers_count: number | null; follows_count: number | null; media_count: number | null
    profile_picture_url: string | null; website: string | null
  }
  media: IgPost[]
  insights_note: string | null
  ads: { status: "ok" | "not_connected" | "error"; message: string | null }
  ad_only: AdOnlyPost[]
  fetched_at: string
}

const cache = new TtlCache<IgResponse>(10 * 60_000)
const MEDIA_TYPES = new Set(["IMAGE", "VIDEO", "CAROUSEL_ALBUM"])
const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : null)

export async function GET(req: Request) {
  try {
    const ctx = await requirePageAccess("/social", "owner")
    const limit = checkRateLimit(`social-instagram:${ctx.userId}`, { limit: 30, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)

    const refresh = new URL(req.url).searchParams.get("refresh") === "1"
    const cacheKey = ctx.accountId
    const hit = cache.get(cacheKey, refresh ? 60_000 : undefined)
    if (hit) return NextResponse.json(hit)

    const rows = await ctx.db.$queryRaw<{
      access_token: string | null
      instagram_account_id: string | null
      status: string
    }[]>`
      SELECT access_token, instagram_account_id, status
      FROM instagram_config
      WHERE account_id = ${ctx.accountId}::uuid
      LIMIT 1
    `

    const cfg = rows[0]
    if (!cfg?.access_token || !cfg.instagram_account_id || cfg.status !== "connected") {
      return NextResponse.json({ error: "Instagram is not connected. Connect it in Settings → Channels." }, { status: 404 })
    }

    let token: string | null = null
    try { token = openStoredSecret(cfg.access_token) } catch { token = null }
    const igId = cfg.instagram_account_id
    if (!token || !NUMERIC.test(igId)) return NextResponse.json({ error: "Run Test connection in Settings first." }, { status: 400 })
    // Instagram Login token → graph.instagram.com; any other → graph.facebook.com.
    const host = graphHost("instagram", token)

    // Facebook Login also has the totals Instagram's app shows (organic +
    // promoted copies) and reposts_count; Instagram Login does not — there
    // the ad's own likes/comments are added below. A host that refuses the
    // extra fields gets the plain list.
    const BASE_FIELDS = "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count"
    const facebookLogin = host.includes("graph.facebook.com")
    const mediaUrl = (fields: string) => `${host}/${igId}/media?fields=${fields}&limit=100`
    const [profileRes, firstMediaRes, ads] = await Promise.all([
      graphGet(`${host}/${igId}?fields=id,username,name,biography,followers_count,follows_count,media_count,profile_picture_url,website`, token),
      graphGet(mediaUrl(facebookLogin ? `${BASE_FIELDS},total_like_count,total_comments_count,reposts_count` : BASE_FIELDS), token, 10_000),
      loadPostAds(ctx.accountId),
    ])
    const mediaRes = !firstMediaRes.ok && facebookLogin && firstMediaRes.code === 100
      ? await graphGet(mediaUrl(BASE_FIELDS), token, 10_000)
      : firstMediaRes

    if (!profileRes.ok) {
      console.error("[social/instagram] Meta error:", profileRes.status, profileRes.code, profileRes.message)
      return NextResponse.json({ error: explainMetaError({ code: profileRes.code ?? undefined, message: profileRes.message ?? undefined }, profileRes.status || 502) }, { status: 502 })
    }
    const p = profileRes.data

    // Up to 5 pages (500 posts); "next" links only to Meta's own host, token stripped.
    const raw: Array<Record<string, unknown>> = []
    if (mediaRes.ok) {
      let page = mediaRes.data
      raw.push(...(Array.isArray(page.data) ? (page.data as Array<Record<string, unknown>>) : []))
      for (let i = 0; i < 4; i++) {
        const next = nextPageUrl((page.paging as { next?: unknown } | undefined)?.next)
        if (!next) break
        const r = await graphGet(next, token, 10_000)
        if (!r.ok) break
        page = r.data
        raw.push(...(Array.isArray(page.data) ? (page.data as Array<Record<string, unknown>>) : []))
      }
    } else {
      console.error("[social/instagram] media list refused:", mediaRes.status, mediaRes.code, mediaRes.message)
    }

    const media: IgPost[] = raw
      .filter((m) => typeof m.id === "string" && NUMERIC.test(m.id))
      .map((m) => {
        const type = typeof m.media_type === "string" && MEDIA_TYPES.has(m.media_type) ? (m.media_type as IgPost["media_type"]) : null
        return {
          id: m.id as string,
          caption: str(m.caption, 2200),
          media_type: type,
          product_type: str(m.media_product_type, 20),
          picture: safeImageUrl(type === "VIDEO" ? (m.thumbnail_url ?? m.media_url) : (m.media_url ?? m.thumbnail_url)),
          permalink: safePermalink(m.permalink),
          timestamp: str(m.timestamp, 40),
          // Hidden like counts come without like_count: unknown, not 0.
          // like_count / comments_count leave out the promoted copy of the
          // post; Instagram shows the total (combinedCount).
          ...(() => {
            const adRow = ads.byIgMedia.get(m.id as string)
            const likes = combinedCount({ organic: num(m.like_count), total: num(m.total_like_count), fromAd: adRow?.engagement?.likes ?? null })
            const comments = combinedCount({ organic: num(m.comments_count), total: num(m.total_comments_count), fromAd: adRow?.engagement?.comments ?? null })
            return { likes: likes.value, likes_from_ad: likes.fromAd, comments: comments.value, comments_from_ad: comments.fromAd }
          })(),
          reposts: num(m.reposts_count),
          shares: null, saves: null, views: null, reach: null, total_interactions: null,
          insights: false,
          ad: publicAd(ads.byIgMedia.get(m.id as string)),
        }
      })

    // Insights for the newest posts only: opening the screen must not spend
    // hundreds of Meta calls. Older posts keep likes / comments; the rest is "—".
    const head = media.slice(0, INSIGHT_POSTS)
    for (let i = 0; i < head.length; i += CONCURRENCY) {
      await Promise.all(head.slice(i, i + CONCURRENCY).map(async (post) => {
        const ins = await igPostInsights(host, post.id, token as string)
        Object.assign(post, { views: ins.views, reach: ins.reach, saves: ins.saves, shares: ins.shares, total_interactions: ins.total_interactions, insights: ins.available })
        // Reposts: only when the full insights set worked (a host without
        // views will not know reposts either) and Meta did not already give it.
        if (ins.views !== null && post.reposts === null) post.reposts = await igReposts(host, post.id, token as string)
      }))
    }
    const anyInsights = head.some((m) => m.insights)
    const insights_note = head.length > 0 && !anyInsights
      ? "Meta did not give post insights (views, reach, saves, shares). Reconnect Instagram with the insights permission to see them."
      : media.length > INSIGHT_POSTS ? `Views, reach, saves and shares are shown for the newest ${INSIGHT_POSTS} posts.` : null

    const body: IgResponse = {
      profile: {
        id: typeof p.id === "string" ? p.id : igId,
        username: str(p.username, 100) ?? "",
        name: str(p.name, 200),
        biography: str(p.biography, 1000),
        followers_count: num(p.followers_count),
        follows_count: num(p.follows_count),
        media_count: num(p.media_count),
        profile_picture_url: safeImageUrl(p.profile_picture_url),
        website: typeof p.website === "string" && /^https?:\/\//i.test(p.website.trim()) && safeHref(p.website.trim()) ? p.website.trim().slice(0, 300) : null,
      },
      media,
      insights_note,
      ads: { status: ads.status, message: ads.message },
      // Not limited to this Instagram account (an agency ad account runs
      // other brands' ads too), so ad-only Instagram posts are not listed.
      ad_only: [],
      fetched_at: new Date().toISOString(),
    }
    cache.set(cacheKey, body)
    return NextResponse.json(body)
  } catch (err) {
    // Not signed in / not allowed → 401/403; anything else is logged, with plain words.
    return toErrorResponse(err)
  }
}

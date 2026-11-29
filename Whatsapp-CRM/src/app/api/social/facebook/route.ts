import { NextResponse } from "next/server"
import { requirePageAccess, toErrorResponse } from "@/lib/auth/account"
import { openStoredSecret } from "@/lib/whatsapp/encryption"
import { explainMetaError, graphHost } from "@/lib/meta/social-messaging"
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit"
import { safeImageUrl, safePermalink } from "@/lib/meta/social-comments"
import {
  adOnly, fbPostInsights, graphGet, loadPostAds, num, publicAd,
  TtlCache, type AdOnlyPost, type PostAd,
} from "@/lib/meta/post-stats"

/**
 * GET /api/social/facebook[?refresh=1]
 *
 * The Facebook tab: the Page and its recent posts with real numbers from
 * Meta — reactions and comments (summaries), shares, and from each post's
 * insights views (post_media_view) and people reached
 * (post_total_media_view_unique; post_impressions* were removed). When an
 * ad account is connected, promoted posts carry their spend, reach, clicks
 * and impressions. A number Meta did not give is null (shown as "—"),
 * except shares: Meta leaves that field out when nobody shared, so there an
 * absent field is a real 0. Owner only, with Social access; this
 * workspace's own Page; the token travels in a header and is never
 * returned. Cached 10 minutes per workspace; ?refresh=1 skips a cache
 * older than a minute.
 */
export const dynamic = "force-dynamic"

const NUMERIC = /^\d{1,30}$/
const POSTS = 24
const REACTION_TYPES = new Set(["LIKE", "LOVE", "HAHA", "WOW", "SAD", "ANGRY", "CARE"])

export interface FbPost {
  id: string
  message: string | null
  created_time: string | null
  picture: string | null
  permalink: string | null
  likes: number | null
  comments: number | null
  shares: number | null
  views: number | null
  reach: number | null
  insights: boolean
  reactions: Array<{ id: string; name: string; type: string }>
  ad: PostAd | null
}

export interface FbResponse {
  page: { id: string; name: string; about: string | null; followers_count: number | null; fan_count: number | null; picture: string | null; cover: string | null }
  posts: FbPost[]
  permission_required: boolean
  posts_error: string | null
  insights_note: string | null
  ads: { status: "ok" | "not_connected" | "error"; message: string | null }
  ad_only: AdOnlyPost[]
  fetched_at: string
}

const cache = new TtlCache<FbResponse>(10 * 60_000)
// One Meta fetch per workspace at a time: callers who arrive while it runs
// wait for it and get its result, instead of starting their own ~100 calls
// on the Page token Messenger and comment replies also need.
const inflight = new Map<string, Promise<void>>()
const POST_CONCURRENCY = 10
const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : null)
const summary = (v: unknown) => num((v as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count)

export async function GET(req: Request) {
  try {
    const ctx = await requirePageAccess("/social", "owner")
    const limit = checkRateLimit(`social-facebook:${ctx.userId}`, { limit: 30, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)

    const refresh = new URL(req.url).searchParams.get("refresh") === "1"
    const cacheKey = ctx.accountId
    const hit = cache.get(cacheKey, refresh ? 60_000 : undefined)
    if (hit) return NextResponse.json(hit)
    const running = inflight.get(cacheKey)
    if (running) {
      await running.catch(() => {})
      const fresh = cache.get(cacheKey)
      if (fresh) return NextResponse.json(fresh)
    }
    let finish: () => void = () => {}
    inflight.set(cacheKey, new Promise<void>((resolve) => { finish = resolve }))
    try {

    const rows = await ctx.db.$queryRaw<{
      access_token: string | null
      page_id: string | null
      status: string
    }[]>`
      SELECT access_token, page_id, status
      FROM facebook_config
      WHERE account_id = ${ctx.accountId}::uuid
      LIMIT 1
    `.catch(() => [])

    const cfg = rows[0]
    if (!cfg?.access_token || !cfg.page_id) {
      return NextResponse.json({ error: "Facebook Page is not connected. Connect it in Settings → Channels." }, { status: 404 })
    }

    let token: string | null = null
    try { token = openStoredSecret(cfg.access_token) } catch { token = null }
    const pageId = cfg.page_id
    if (!token || !NUMERIC.test(pageId)) {
      return NextResponse.json({ error: "Run Test connection in Settings first." }, { status: 400 })
    }
    const base = graphHost("facebook", token)

    // Step 1: basic page info (works without pages_read_engagement).
    const basic = await graphGet(`${base}/${pageId}?fields=id,name`, token)
    const ads = { status: "not_connected" as const, message: null }
    if (!basic.ok) {
      if (basic.code === 190) {
        return NextResponse.json({ error: explainMetaError({ code: 190 }, 502) }, { status: 502 })
      }
      console.error("[social/facebook] page refused:", basic.status, basic.code, basic.message)
      const body: FbResponse = {
        page: { id: pageId, name: `Page ${pageId}`, about: null, followers_count: null, fan_count: null, picture: null, cover: null },
        posts: [], permission_required: true, posts_error: null, insights_note: null, ads, ad_only: [], fetched_at: new Date().toISOString(),
      }
      return NextResponse.json(body)
    }

    // Step 2: engagement fields — need pages_read_engagement.
    const [more, adsResult] = await Promise.all([
      graphGet(`${base}/${pageId}?fields=about,bio,fan_count,followers_count,picture.type(large),cover`, token),
      loadPostAds(ctx.accountId),
    ])
    const permissionRequired = !more.ok && (more.code === 100 || more.code === 10 || more.code === 200 || /pages_read_engagement/.test(more.message ?? ""))
    const m = more.ok ? more.data : {}
    const page: FbResponse["page"] = {
      id: pageId,
      name: str(basic.data.name, 200) ?? `Page ${pageId}`,
      about: str(m.about, 500) ?? str(m.bio, 500),
      followers_count: num(m.followers_count),
      fan_count: num(m.fan_count),
      picture: safeImageUrl((m.picture as { data?: { url?: unknown } } | undefined)?.data?.url),
      cover: safeImageUrl((m.cover as { source?: unknown } | undefined)?.source),
    }

    // Step 3: posts with counts; if refused, the same posts without counts.
    let posts: FbPost[] = []
    let postsError: string | null = null
    if (!permissionRequired) {
      const full = await graphGet(`${base}/${pageId}/posts?fields=id,message,created_time,full_picture,permalink_url,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)&limit=${POSTS}`, token, 10_000)
      const withCounts = full.ok
      const list = full.ok ? full : await graphGet(`${base}/${pageId}/posts?fields=id,message,created_time,full_picture,permalink_url&limit=${POSTS}`, token, 10_000)
      if (!list.ok) {
        console.error("[social/facebook] posts refused:", list.status, list.code, list.message)
        // Meta's own words stay in the log.
        postsError = explainMetaError({ code: list.code ?? undefined, message: list.message ?? undefined }, 400)
      } else {
        const raw = (Array.isArray(list.data.data) ? (list.data.data as Array<Record<string, unknown>>) : [])
          .filter((p) => typeof p.id === "string" && /^\d{1,30}_\d{1,40}$/.test(p.id))
          .slice(0, POSTS)
        const one = async (p: Record<string, unknown>): Promise<FbPost> => {
          const id = p.id as string
          const [ins, react] = await Promise.all([
            fbPostInsights(base, id, token as string),
            graphGet(`${base}/${id}/reactions?fields=id,name,type&limit=50`, token as string),
          ])
          const reactions = react.ok && Array.isArray(react.data.data)
            ? (react.data.data as Array<Record<string, unknown>>)
                .filter((r) => typeof r.id === "string" && typeof r.name === "string" && typeof r.type === "string" && REACTION_TYPES.has(r.type))
                .map((r) => ({ id: (r.id as string).slice(0, 40), name: (r.name as string).slice(0, 100), type: r.type as string }))
            : []
          return {
            id,
            message: str(p.message, 5000),
            created_time: str(p.created_time, 40),
            picture: safeImageUrl(p.full_picture),
            permalink: safePermalink(p.permalink_url),
            likes: withCounts ? summary(p.reactions) : null,
            comments: withCounts ? summary(p.comments) : null,
            // Meta leaves "shares" out when nobody shared: that is a real 0 —
            // but only when the field was asked for.
            shares: withCounts ? (num((p.shares as { count?: unknown } | undefined)?.count) ?? 0) : null,
            views: ins.views,
            reach: ins.reach,
            insights: ins.available,
            reactions,
            ad: publicAd(adsResult.byStory.get(id)),
          }
        }
        // Ten posts at a time (each needs up to four Meta calls).
        posts = []
        for (let i = 0; i < raw.length; i += POST_CONCURRENCY) {
          posts.push(...(await Promise.all(raw.slice(i, i + POST_CONCURRENCY).map(one))))
        }
      }
    }

    const insights_note = posts.length > 0 && !posts.some((p) => p.insights)
      ? "Meta did not give post views or reach. Reconnect the Page with the read_insights permission to see them."
      : null
    const shown = new Set(posts.map((p) => p.id))
    const body: FbResponse = {
      page,
      posts,
      permission_required: permissionRequired,
      posts_error: postsError,
      insights_note,
      ads: { status: adsResult.status, message: adsResult.message },
      ad_only: adsResult.status === "ok" ? adOnly(adsResult.byStory, shown, (key) => key.startsWith(`${pageId}_`)) : [],
      fetched_at: new Date().toISOString(),
    }
    cache.set(cacheKey, body)
    return NextResponse.json(body)
    } finally {
      inflight.delete(cacheKey)
      finish()
    }
  } catch (err) {
    // Not signed in / not allowed → 401/403; anything else is logged, with plain words.
    return toErrorResponse(err)
  }
}

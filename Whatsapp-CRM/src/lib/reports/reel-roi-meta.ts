/**
 * The Meta side of the Reel ROI ledger: per-post views, reach, likes,
 * shares, saves and ad spend, read with the helpers the Social tabs use
 * (src/lib/meta/post-stats.ts). Read-only, token in the header only, never
 * returned. Bounded: one media/posts list page per channel, insights for at
 * most META_INSIGHT_POSTS posts, ten at a time; cached 10 minutes per
 * workspace and period.
 *
 * A post published inside the period gets a ledger row even with no
 * comments (its entry carries `channel`); a commented post published
 * earlier is enriched when Meta's list still holds it.
 *
 * No next/server here.
 */

import { prisma } from '@/lib/db'
import { openStoredSecret } from '@/lib/whatsapp/encryption'
import { graphHost } from '@/lib/meta/social-messaging'
import { safeImageUrl, safePermalink } from '@/lib/meta/social-comments'
import { fbPostInsights, graphGet, igPostInsights, loadPostAds, num, TtlCache } from '@/lib/meta/post-stats'
import type { Channel, PostMeta } from './reel-roi'

export const META_INSIGHT_POSTS = 50
const CONCURRENCY = 10
const NUMERIC = /^\d{1,30}$/
const FB_POST = /^\d{1,30}_\d{1,40}$/

export type MetaEntry = PostMeta & { channel?: Channel }
export interface ReelMeta {
  map: Map<string, MetaEntry>
  notes: string[]
}

const cache = new TtlCache<ReelMeta>(10 * 60_000, 200)
const inflight = new Map<string, Promise<ReelMeta>>()
const str = (v: unknown, max: number) => (typeof v === 'string' && v ? v.slice(0, max) : null)
const summary = (v: unknown) => num((v as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count)

function inRange(ts: unknown, from: Date, to: Date): boolean {
  if (typeof ts !== 'string') return false
  const t = Date.parse(ts)
  return Number.isFinite(t) && t >= from.getTime() && t < to.getTime()
}

async function pool<T>(items: T[], fn: (x: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += CONCURRENCY) await Promise.all(items.slice(i, i + CONCURRENCY).map(fn))
}

export async function loadReelMeta(a: { accountId: string; from: Date; to: Date; channel: Channel | null; commented: string[]; refresh?: boolean }): Promise<ReelMeta> {
  const key = `${a.accountId}|${a.from.toISOString()}|${a.to.toISOString()}|${a.channel ?? 'all'}`
  const hit = cache.get(key, a.refresh ? 60_000 : undefined)
  if (hit) return hit
  const running = inflight.get(key)
  if (running) return running
  const p = build(a).then((r) => { cache.set(key, r); return r }).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

async function build(a: { accountId: string; from: Date; to: Date; channel: Channel | null; commented: string[] }): Promise<ReelMeta> {
  const map = new Map<string, MetaEntry>()
  const notes: string[] = []
  const commented = new Set(a.commented)
  const [ig, fb, ads] = await Promise.all([
    a.channel === 'facebook' ? [] : prisma.$queryRaw<Array<{ access_token: string | null; instagram_account_id: string | null; status: string }>>`
      SELECT access_token, instagram_account_id, status FROM instagram_config WHERE account_id = ${a.accountId}::uuid LIMIT 1`.catch(() => []),
    a.channel === 'instagram' ? [] : prisma.$queryRaw<Array<{ access_token: string | null; page_id: string | null }>>`
      SELECT access_token, page_id FROM facebook_config WHERE account_id = ${a.accountId}::uuid LIMIT 1`.catch(() => []),
    loadPostAds(a.accountId).catch(() => null),
  ])
  if (ads?.message) notes.push(ads.message)
  const insightTodo: Array<() => Promise<void>> = []
  const insightFirst: Array<() => Promise<void>> = []
  const queue = (k: string, f: () => Promise<void>) => (commented.has(k) ? insightFirst : insightTodo).push(f)

  // ── Instagram ──
  const igc = ig[0]
  let igToken: string | null = null
  try { igToken = igc?.access_token ? openStoredSecret(igc.access_token) : null } catch { igToken = null }
  if (igc && igc.status === 'connected' && igToken && igc.instagram_account_id && NUMERIC.test(igc.instagram_account_id)) {
    const host = graphHost('instagram', igToken)
    const tok = igToken
    const list = await graphGet(`${host}/${igc.instagram_account_id}/media?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=100`, tok, 10_000)
    const rows = list.ok && Array.isArray(list.data.data) ? (list.data.data as Array<Record<string, unknown>>) : []
    if (!list.ok) notes.push('Instagram posts could not be read from Meta; their views and reach show as —.')
    for (const m of rows) {
      if (typeof m.id !== 'string' || !NUMERIC.test(m.id)) continue
      const k = `instagram:${m.id}`
      const published = inRange(m.timestamp, a.from, a.to)
      if (!published && !commented.has(k)) continue
      const isVideo = m.media_type === 'VIDEO'
      const ad = ads?.byIgMedia.get(m.id)
      map.set(k, {
        ...(published ? { channel: 'instagram' as const } : {}),
        caption: str(m.caption, 300),
        permalink: safePermalink(m.permalink),
        picture: safeImageUrl(isVideo ? (m.thumbnail_url ?? m.media_url) : (m.media_url ?? m.thumbnail_url)),
        media_type: m.media_product_type === 'REELS' ? 'REEL' : str(m.media_type, 20),
        published_at: str(m.timestamp, 40),
        likes: num(m.like_count),
        comments: num(m.comments_count),
        views: null, reach: null, shares: null, saves: null,
        ad: ad ? { spend: ad.spend, currency: ad.currency, active: ad.active } : null,
        likesFromAd: ad?.engagement?.likes ?? null,
        commentsFromAd: ad?.engagement?.comments ?? null,
      })
      queue(k, async () => {
        const ins = await igPostInsights(host, m.id as string, tok)
        const e = map.get(k)
        if (e) Object.assign(e, { views: ins.views, reach: ins.reach, shares: ins.shares, saves: ins.saves })
      })
    }
  }

  // ── Facebook ──
  const fbc = fb[0]
  let fbToken: string | null = null
  try { fbToken = fbc?.access_token ? openStoredSecret(fbc.access_token) : null } catch { fbToken = null }
  if (fbc && fbToken && fbc.page_id && NUMERIC.test(fbc.page_id)) {
    const base = graphHost('facebook', fbToken)
    const tok = fbToken
    const list = await graphGet(`${base}/${fbc.page_id}/posts?fields=id,message,created_time,full_picture,permalink_url,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)&limit=100`, tok, 10_000)
    const rows = list.ok && Array.isArray(list.data.data) ? (list.data.data as Array<Record<string, unknown>>) : []
    if (!list.ok) notes.push('Facebook posts could not be read from Meta; their views and reach show as —.')
    for (const p of rows) {
      if (typeof p.id !== 'string' || !FB_POST.test(p.id)) continue
      const k = `facebook:${p.id}`
      const published = inRange(p.created_time, a.from, a.to)
      if (!published && !commented.has(k)) continue
      const ad = ads?.byStory.get(p.id)
      map.set(k, {
        ...(published ? { channel: 'facebook' as const } : {}),
        caption: str(p.message, 300),
        permalink: safePermalink(p.permalink_url),
        picture: safeImageUrl(p.full_picture),
        media_type: 'POST',
        published_at: str(p.created_time, 40),
        likes: summary(p.reactions),
        comments: summary(p.comments),
        // Meta leaves "shares" out when nobody shared: a real 0 here.
        shares: num((p.shares as { count?: unknown } | undefined)?.count) ?? 0,
        views: null, reach: null, saves: null,
        ad: ad ? { spend: ad.spend, currency: ad.currency, active: ad.active } : null,
      })
      queue(k, async () => {
        const ins = await fbPostInsights(base, p.id as string, tok)
        const e = map.get(k)
        if (e) Object.assign(e, { views: ins.views, reach: ins.reach })
      })
    }
  }

  // Older commented posts Meta's list no longer holds: ad spend still applies.
  for (const k of commented) {
    if (map.has(k) || !ads) continue
    const [ch, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)]
    const ad = ch === 'instagram' ? ads.byIgMedia.get(id) : ads.byStory.get(id)
    if (ad) map.set(k, { views: null, reach: null, shares: null, saves: null, ad: { spend: ad.spend, currency: ad.currency, active: ad.active } })
  }

  // Commented posts first, then the newest published ones.
  const all = [...insightFirst, ...insightTodo]
  const ordered = all.slice(0, META_INSIGHT_POSTS)
  if (all.length > META_INSIGHT_POSTS) notes.push(`Views and reach are shown for ${META_INSIGHT_POSTS} posts; the rest show —.`)
  await pool(ordered, (f) => f())
  return { map, notes }
}

/**
 * Real per-post numbers for the Social screen (Instagram and Facebook tabs).
 *
 *  - Every call sends the token in an `Authorization: Bearer` header —
 *    never in the URL, never back to the browser — and gives up after a
 *    few seconds (AbortSignal.timeout).
 *  - A number Meta did not give is null (the screen shows "—"), never a
 *    made-up 0. The one exception is Facebook `shares`, which Meta leaves
 *    out when nobody shared: there an absent field really is 0.
 *  - One rejected insights metric fails the whole insights call, so each
 *    post tries the full metric set first and then smaller ones.
 *  - Ads: the workspace's connected ad accounts are read through the
 *    Marketing API; an ad whose creative points at a post marks that post
 *    as promoted (boosts are ads too) with its lifetime spend, reach,
 *    clicks and impressions.
 *
 * No next/server here, so a background job may import it later.
 */

import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/whatsapp/encryption'
import { spendAccounts } from '@/lib/ads/performance'
import { safeGraphUrl } from './social-insights'
import { safeImageUrl } from './social-comments'
import { MARKETING_API_BASE } from './versions'

export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Marketing API numbers come as strings ("12.34"). */
const numStr = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string' || !/^-?\d+(\.\d+)?$/.test(v.trim())) return null
  return Number(v)
}

export type GraphResult = { ok: true; data: Record<string, unknown> } | { ok: false; status: number; code: number | null; message: string | null }

/** GET from Meta with the token in the header only. */
export async function graphGet(url: string, token: string, ms = 8000): Promise<GraphResult> {
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: AbortSignal.timeout(ms) })
    const d = (await res.json().catch(() => null)) as (Record<string, unknown> & { error?: { code?: unknown; message?: unknown } }) | null
    if (res.ok && d && !d.error) return { ok: true, data: d }
    return { ok: false, status: res.status, code: typeof d?.error?.code === 'number' ? d.error.code : null, message: typeof d?.error?.message === 'string' ? d.error.message : null }
  } catch {
    return { ok: false, status: 0, code: null, message: null }
  }
}

/**
 * A "next page" link from Meta, made safe to follow: Meta's own Graph host
 * only, and any access_token Meta echoed into it removed (the header
 * carries the token).
 */
export function nextPageUrl(raw: unknown): string | null {
  const safe = safeGraphUrl(raw)
  if (!safe) return null
  const u = new URL(safe)
  u.searchParams.delete('access_token')
  return u.toString()
}

export function insightValue(data: unknown, name: string): number | null {
  if (!Array.isArray(data)) return null
  const m = (data as Array<{ name?: string; value?: unknown; values?: Array<{ value?: unknown }>; total_value?: { value?: unknown } }>).find((x) => x?.name === name)
  if (!m) return null
  return num(m.value) ?? num(m.total_value?.value) ?? num(m.values?.[0]?.value)
}

// ── Instagram ──────────────────────────────────────────────────────────────

/** Current media metrics (impressions was removed in 2025; video_views too). */
export const IG_METRIC_SETS = [
  'views,reach,saved,shares,total_interactions',
  'reach,saved,shares,total_interactions',
  'reach,saved',
  'reach',
] as const

export interface IgPostInsights { views: number | null; reach: number | null; saves: number | null; shares: number | null; total_interactions: number | null; available: boolean }

export async function igPostInsights(host: string, mediaId: string, token: string): Promise<IgPostInsights> {
  const empty: IgPostInsights = { views: null, reach: null, saves: null, shares: null, total_interactions: null, available: false }
  if (!/^\d{1,40}$/.test(mediaId)) return empty
  for (const set of IG_METRIC_SETS) {
    const r = await graphGet(`${host}/${mediaId}/insights?metric=${set}`, token)
    if (r.ok) {
      return {
        views: insightValue(r.data.data, 'views'),
        reach: insightValue(r.data.data, 'reach'),
        saves: insightValue(r.data.data, 'saved'),
        shares: insightValue(r.data.data, 'shares'),
        total_interactions: insightValue(r.data.data, 'total_interactions'),
        available: true,
      }
    }
    // No permission / bad token / timeout: a smaller set will not help.
    if (r.status === 0 || r.code === 190 || r.code === 10 || r.code === 200 || r.code === 4 || r.code === 17 || r.code === 32) return empty
  }
  return empty
}

/** Reposts (2025+ metric). Asked separately so a host that does not know it
 *  never costs the other numbers; null when Meta does not give it. */
export async function igReposts(host: string, mediaId: string, token: string): Promise<number | null> {
  if (!/^\d{1,40}$/.test(mediaId)) return null
  const r = await graphGet(`${host}/${mediaId}/insights?metric=reposts`, token)
  return r.ok ? insightValue(r.data.data, 'reposts') : null
}

/**
 * Likes and comments on the promoted copy of a post, from the ad's
 * lifetime insights `actions`. Meta's like_count / comments_count leave
 * these out, while Instagram's app counts them. null = unknown.
 */
export function adEngagement(actions: unknown): { likes: number | null; comments: number | null } {
  const out = { likes: null as number | null, comments: null as number | null }
  if (!Array.isArray(actions)) return out
  for (const a of actions as Array<{ action_type?: unknown; value?: unknown }>) {
    const v = numStr(a?.value)
    if (v === null) continue
    if (a.action_type === 'post_reaction') out.likes = (out.likes ?? 0) + v
    else if (a.action_type === 'comment') out.comments = (out.comments ?? 0) + v
  }
  return out
}

/**
 * The number Instagram shows: Meta's total when it gives one (Facebook
 * Login), otherwise the organic count plus the ad's own (Instagram Login).
 * An unknown organic count (hidden likes) stays unknown.
 */
export function combinedCount(a: { organic: number | null; total: number | null; fromAd: number | null }): { value: number | null; fromAd: number | null } {
  if (a.total !== null) return { value: a.total, fromAd: null }
  if (a.organic === null) return { value: null, fromAd: null }
  if (a.fromAd !== null && a.fromAd > 0) return { value: a.organic + a.fromAd, fromAd: a.fromAd }
  return { value: a.organic, fromAd: null }
}

// ── Facebook ───────────────────────────────────────────────────────────────

/** post_impressions* were removed; these are the replacements. */
export const FB_METRIC_SETS = ['post_media_view,post_total_media_view_unique', 'post_media_view', 'post_total_media_view_unique'] as const

export interface FbPostInsights { views: number | null; reach: number | null; available: boolean }

export async function fbPostInsights(base: string, postId: string, token: string): Promise<FbPostInsights> {
  const empty: FbPostInsights = { views: null, reach: null, available: false }
  if (!/^\d{1,30}_\d{1,40}$/.test(postId) && !/^\d{1,40}$/.test(postId)) return empty
  let views: number | null = null
  let reach: number | null = null
  let available = false
  for (const set of FB_METRIC_SETS) {
    const r = await graphGet(`${base}/${postId}/insights?metric=${set}`, token)
    if (r.ok) {
      available = true
      views = views ?? insightValue(r.data.data, 'post_media_view')
      reach = reach ?? insightValue(r.data.data, 'post_total_media_view_unique')
      if (set === FB_METRIC_SETS[0]) break
    } else if (r.status === 0 || r.code === 190 || r.code === 10 || r.code === 200 || r.code === 4 || r.code === 17 || r.code === 32) {
      break
    }
  }
  return { views, reach, available }
}

// ── Ads (Marketing API) ────────────────────────────────────────────────────

export interface PostAd {
  ad_count: number
  active: boolean
  spend: number | null
  reach: number | null
  clicks: number | null
  impressions: number | null
  currency: string | null
}

export interface AdOnlyPost extends PostAd {
  key: string
  name: string | null
  text: string | null
  picture: string | null
}

export interface PostAds {
  status: 'ok' | 'not_connected' | 'error'
  message: string | null
  /** Facebook post id ("pageid_postid") → its ads. */
  byStory: Map<string, PostAd & { name: string | null; text: string | null; picture: string | null }>
  /** Instagram media id → its ads. */
  byIgMedia: Map<string, PostAd & { name: string | null; text: string | null; picture: string | null; engagement?: { likes: number | null; comments: number | null } }>
}

interface AdAccount { adAccountId: string; token: string; currency: string | null }

/** This workspace's ad accounts (Connect Ads first, then the older single-account setting). */
async function adAccountsFor(accountId: string): Promise<AdAccount[]> {
  const many = await spendAccounts(accountId).catch(() => [] as AdAccount[])
  if (many.length > 0) return many.slice(0, 10)
  const cfg = await prisma.metaAdsConfig.findUnique({ where: { account_id: accountId }, select: { status: true, access_token: true, ad_account_id: true } }).catch(() => null)
  const id = (cfg?.ad_account_id ?? '').trim().replace(/^act_/, '')
  if (!cfg || cfg.status !== 'connected' || !cfg.access_token || !/^\d{5,30}$/.test(id)) return []
  try { return [{ adAccountId: id, token: decrypt(cfg.access_token), currency: null }] } catch { return [] }
}

const AD_FIELDS = 'id,name,effective_status,creative{effective_object_story_id,effective_instagram_media_id,thumbnail_url,body},insights.date_preset(maximum){spend,reach,clicks,impressions,account_currency,actions}'

function addInto(target: PostAd, ad: { active: boolean; spend: number | null; reach: number | null; clicks: number | null; impressions: number | null; currency: string | null }) {
  const sum = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b)
  target.ad_count += 1
  target.active = target.active || ad.active
  // Spend in two currencies cannot be added up.
  if (target.ad_count > 1 && target.currency && ad.currency && target.currency !== ad.currency) {
    target.spend = null
    target.currency = null
  } else {
    target.spend = sum(target.spend, ad.spend)
    target.currency = target.currency ?? ad.currency
  }
  target.reach = sum(target.reach, ad.reach)
  target.clicks = sum(target.clicks, ad.clicks)
  target.impressions = sum(target.impressions, ad.impressions)
}

/** Every ad in the workspace's ad accounts, grouped by the post it promotes. */
export async function loadPostAds(accountId: string): Promise<PostAds> {
  const out: PostAds = { status: 'ok', message: null, byStory: new Map(), byIgMedia: new Map() }
  const accounts = await adAccountsFor(accountId)
  if (accounts.length === 0) {
    return { ...out, status: 'not_connected', message: 'No ad account is connected, so ad spend is not shown. Connect one in Settings → Ads.' }
  }
  let failed = 0
  for (const acct of accounts) {
    let next: string | null = `${MARKETING_API_BASE}/act_${acct.adAccountId}/ads?fields=${encodeURIComponent(AD_FIELDS)}&limit=50`
    let ok = true
    for (let page = 0; next && page < 6; page++) {
      const r = await graphGet(next, acct.token, 10_000)
      if (!r.ok) {
        console.warn('[social post ads] Meta refused ads list:', r.status, r.code, r.message?.slice(0, 160))
        if (page === 0) ok = false
        break
      }
      const rows = Array.isArray(r.data.data) ? (r.data.data as Array<Record<string, unknown>>) : []
      for (const row of rows) {
        const creative = (row.creative ?? {}) as Record<string, unknown>
        const story = typeof creative.effective_object_story_id === 'string' && /^\d{1,30}_\d{1,40}$/.test(creative.effective_object_story_id) ? creative.effective_object_story_id : null
        const igMedia = typeof creative.effective_instagram_media_id === 'string' && /^\d{1,40}$/.test(creative.effective_instagram_media_id) ? creative.effective_instagram_media_id : null
        if (!story && !igMedia) continue
        const ins = (Array.isArray((row.insights as { data?: unknown } | undefined)?.data) ? ((row.insights as { data: Array<Record<string, unknown>> }).data[0]) : undefined) ?? null
        const cur = typeof ins?.account_currency === 'string' && /^[A-Z]{3}$/.test(ins.account_currency) ? ins.account_currency : acct.currency
        const ad = {
          active: row.effective_status === 'ACTIVE',
          spend: ins ? numStr(ins.spend) : null,
          reach: ins ? numStr(ins.reach) : null,
          clicks: ins ? numStr(ins.clicks) : null,
          impressions: ins ? numStr(ins.impressions) : null,
          currency: cur ?? null,
        }
        const meta = {
          name: typeof row.name === 'string' ? row.name.slice(0, 200) : null,
          text: typeof creative.body === 'string' ? creative.body.slice(0, 500) : null,
          picture: safeImageUrl(creative.thumbnail_url),
        }
        for (const [map, key] of [[out.byStory, story], [out.byIgMedia, igMedia]] as const) {
          if (!key) continue
          const have = map.get(key) ?? { ad_count: 0, active: false, spend: null, reach: null, clicks: null, impressions: null, currency: null, ...meta }
          addInto(have, ad)
          map.set(key, have)
        }
        // Likes/comments on the promoted copy (Instagram counts them; the
        // media's like_count does not).
        if (igMedia) {
          const e = adEngagement(ins?.actions)
          const have = out.byIgMedia.get(igMedia)
          if (have) {
            const sum = (x: number | null | undefined, y: number | null) => (x == null ? y : y === null ? x : x + y)
            have.engagement = { likes: sum(have.engagement?.likes, e.likes), comments: sum(have.engagement?.comments, e.comments) }
          }
        }
      }
      next = nextPageUrl((r.data.paging as { next?: unknown } | undefined)?.next)
    }
    if (!ok) failed++
  }
  if (failed === accounts.length) {
    return { ...out, status: 'error', message: 'Could not read your ads from Meta. Check the ad account and its access in Settings → Ads.' }
  }
  if (failed > 0) out.message = 'Some ad accounts could not be read — check them in Settings → Ads.'
  return out
}

/** The public shape of a post's ads (no picture/name duplication). */
export function publicAd(a: (PostAd & { name: string | null }) | undefined): PostAd | null {
  if (!a) return null
  return { ad_count: a.ad_count, active: a.active, spend: a.spend, reach: a.reach, clicks: a.clicks, impressions: a.impressions, currency: a.currency }
}

/** Ads whose post is not in the list shown (ad-only posts, or older boosted posts). */
export function adOnly(map: PostAds['byStory'], shown: Set<string>, keep: (key: string) => boolean = () => true, max = 30): AdOnlyPost[] {
  const out: AdOnlyPost[] = []
  for (const [key, a] of map) {
    if (shown.has(key) || !keep(key)) continue
    out.push({ key, name: a.name, text: a.text, picture: a.picture, ...publicAd(a)! })
  }
  return out.sort((x, y) => (y.spend ?? -1) - (x.spend ?? -1)).slice(0, max)
}

// ── Small per-workspace cache ──────────────────────────────────────────────

export class TtlCache<T> {
  private map = new Map<string, { at: number; value: T }>()
  constructor(private ttlMs: number, private max = 500) {}
  get(key: string, maxAgeMs = this.ttlMs): T | null {
    const hit = this.map.get(key)
    return hit && Date.now() - hit.at < Math.min(maxAgeMs, this.ttlMs) ? hit.value : null
  }
  set(key: string, value: T) {
    this.map.delete(key)
    this.map.set(key, { at: Date.now(), value })
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
  clear() { this.map.clear() }
}

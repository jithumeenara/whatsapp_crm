"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { SocialInsightsPanel } from "./social-insights-panel"
import { safeHref } from "@/lib/utils"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import {
  Heart, MessageCircle, Bookmark, Eye, Send, Users, Play, Megaphone,
  X, ExternalLink, RefreshCw, Grid3X3, Film, Image as ImageLucide,
  Layers, LayoutGrid, Repeat2,
} from "lucide-react"
import {
  AdBadge, AdDetail, AdOnlyList, AdStrip, count, MetricCell, SocialNotes, total,
  type AdOnlyPost, type AdsInfo, type PostAd,
} from "./post-metrics"

interface IgProfile {
  id: string
  username: string
  name: string | null
  biography: string | null
  followers_count: number | null
  follows_count: number | null
  media_count: number | null
  profile_picture_url: string | null
  website: string | null
}

interface IgMedia {
  id: string
  caption: string | null
  media_type: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM" | null
  product_type: string | null
  picture: string | null
  permalink: string | null
  timestamp: string | null
  likes: number | null
  /** Of likes/comments, how many came from the boosted copy (null when included by Meta or not boosted). */
  likes_from_ad?: number | null
  comments: number | null
  comments_from_ad?: number | null
  reposts?: number | null
  shares: number | null
  saves: number | null
  views: number | null
  reach: number | null
  total_interactions: number | null
  insights: boolean
  ad: PostAd | null
}

interface IgData {
  profile?: IgProfile
  media?: IgMedia[]
  insights_note?: string | null
  ads?: AdsInfo
  ad_only?: AdOnlyPost[]
}

type FilterType = "ALL" | "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM" | "ADS"

function ago(ts: string | null) {
  if (!ts) return ""
  const t = new Date(ts).getTime()
  if (!Number.isFinite(t)) return ""
  const diff = Date.now() - t
  const d = Math.floor(diff / 86400000)
  if (d > 365) return Math.floor(d / 365) + "y ago"
  if (d > 30)  return Math.floor(d / 30)  + "mo ago"
  if (d > 0)   return d + "d ago"
  const h = Math.floor(diff / 3600000)
  if (h > 0)   return h + "h ago"
  return Math.max(0, Math.floor(diff / 60000)) + "m ago"
}

export function InstagramTab() {
  const [loading, setLoading]   = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError]       = useState<string | null>(null)
  const [data, setData]         = useState<IgData | null>(null)
  const [filter, setFilter]     = useState<FilterType>("ALL")
  const [selected, setSelected] = useState<IgMedia | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async (refresh = false) => {
    const seq = ++loadSeq.current
    if (refresh) setRefreshing(true); else setLoading(true)
    setError(null)
    try {
      // Each post's insights are separate Meta calls: give it a minute.
      const res = await apiFetch(`/api/social/instagram${refresh ? "?refresh=1" : ""}`, { timeoutMs: 60_000 })
      const body = await res.json() as IgData
      if (seq !== loadSeq.current) return
      setData(body)
    } catch (err) {
      console.error("[instagram tab] load failed:", err)
      if (seq !== loadSeq.current) return
      setError(errorText(err, "Could not load Instagram posts."))
    } finally {
      if (seq === loadSeq.current) { setLoading(false); setRefreshing(false) }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  if (loading && !data) return <Skeleton />

  if (error && !data) return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3 px-4">
      <div className="h-14 w-14 rounded-full bg-rose-50 flex items-center justify-center" aria-hidden="true">
        <X className="h-7 w-7 text-rose-400" />
      </div>
      <p className="text-[15px] font-semibold text-slate-700 text-center">{error}</p>
      <p className="text-[12px] text-slate-500 text-center max-w-xs">Make sure your Instagram business account is connected in Settings and the connection is still valid.</p>
      <Button variant="outline" onClick={() => void load()} className="mt-2">
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
      </Button>
    </div>
  )

  const profile = data?.profile
  if (!profile) return null
  const media = data?.media ?? []
  const adOnly = data?.ad_only ?? []

  const reels     = media.filter(m => m.media_type === "VIDEO")
  const photos    = media.filter(m => m.media_type === "IMAGE")
  const carousels = media.filter(m => m.media_type === "CAROUSEL_ALBUM")
  const promoted  = media.filter(m => m.ad)
  const filtered  = filter === "ALL" ? media : filter === "ADS" ? promoted : media.filter(m => m.media_type === filter)
  const initial   = (profile.username || profile.name || "I").charAt(0).toUpperCase()

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-5">
      <SocialInsightsPanel channel="instagram" />

      {/* Profile card */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="h-[84px] bg-gradient-to-r from-[#833ab4] via-[#fd1d1d] to-[#fcb045]" aria-hidden="true" />
        <div className="px-4 sm:px-6 pb-5">
          <div className="flex items-end justify-between gap-3 -mt-[38px] mb-3">
            {profile.profile_picture_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={profile.profile_picture_url} alt="" width={76} height={76} className="h-[76px] w-[76px] shrink-0 rounded-full border-4 border-white object-cover shadow-md" />
            ) : (
              <div className="h-[76px] w-[76px] shrink-0 rounded-full border-4 border-white bg-gradient-to-br from-purple-400 to-pink-500 flex items-center justify-center shadow-md" aria-hidden="true">
                <span className="text-2xl font-bold text-white">{initial}</span>
              </div>
            )}
            {profile.username && (
              <a
                href={`https://instagram.com/${encodeURIComponent(profile.username)}`}
                target="_blank" rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-[12px] font-semibold text-white hover:bg-slate-700 transition-colors whitespace-nowrap"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /> Open on Instagram
              </a>
            )}
          </div>

          <div className="mb-4 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              {profile.name && <h2 className="text-[18px] font-bold text-slate-900 break-words">{profile.name}</h2>}
              {profile.username && <span className="text-[13px] text-slate-500 font-medium">@{profile.username}</span>}
            </div>
            {profile.biography && (
              <p className="text-[13px] text-slate-600 mt-1 leading-relaxed whitespace-pre-line break-words">{profile.biography}</p>
            )}
            {profile.website && safeHref(profile.website) && (
              <a href={safeHref(profile.website)} target="_blank" rel="noopener noreferrer"
                className="inline-flex max-w-full items-center gap-1 text-[12px] text-[#C13584] font-semibold mt-1 hover:underline">
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" /><span className="truncate">{profile.website}</span>
              </a>
            )}
          </div>

          <div className="grid grid-cols-3 rounded-xl border border-slate-100 divide-x divide-slate-100 bg-slate-50">
            {[
              { label: "Posts",     value: profile.media_count },
              { label: "Followers", value: profile.followers_count },
              { label: "Following", value: profile.follows_count },
            ].map(({ label, value }) => (
              <div key={label} className="flex flex-col items-center py-3">
                <span className="text-[17px] font-bold text-slate-900 tabular-nums">{count(value)}</span>
                <span className="text-[11px] text-slate-500 font-medium mt-0.5">{label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Totals across the posts listed: only the numbers Meta gave are added up */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: "Views",    value: total(media, m => m.views),    icon: Play },
          { label: "Reach",    value: total(media, m => m.reach),    icon: Eye },
          { label: "Likes",    value: total(media, m => m.likes),    icon: Heart },
          { label: "Comments", value: total(media, m => m.comments), icon: MessageCircle },
          { label: "Shares",   value: total(media, m => m.shares),   icon: Send },
          { label: "Saves",    value: total(media, m => m.saves),    icon: Bookmark },
        ].map(({ label, value, icon: Icon }) => (
          <div key={label} className="bg-white rounded-xl border border-slate-200 shadow-sm px-3 py-3 flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-slate-50 flex items-center justify-center shrink-0" aria-hidden="true">
              <Icon className="h-4 w-4 text-slate-500" />
            </div>
            <div className="min-w-0">
              <p className="text-[17px] font-bold text-slate-900 leading-none tabular-nums">{count(value)}</p>
              <p className="text-[11px] text-slate-500 font-medium mt-1 leading-none">{label}</p>
            </div>
          </div>
        ))}
      </div>

      <SocialNotes ads={data?.ads} insightsNote={data?.insights_note} />

      {/* Posts */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-5 py-3 border-b border-slate-100">
          <div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label="Filter posts">
            {([
              { key: "ALL",            label: "All",       icon: LayoutGrid,  count: media.length },
              { key: "IMAGE",          label: "Photos",    icon: ImageLucide, count: photos.length },
              { key: "VIDEO",          label: "Reels",     icon: Film,        count: reels.length },
              { key: "CAROUSEL_ALBUM", label: "Carousels", icon: Layers,      count: carousels.length },
              ...(promoted.length > 0 ? [{ key: "ADS" as const, label: "Promoted", icon: Megaphone, count: promoted.length }] : []),
            ] as { key: FilterType; label: string; icon: React.ComponentType<{ className?: string }>; count: number }[]).map(({ key, label, icon: Icon, count: c }) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                aria-pressed={filter === key}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-semibold transition-colors ${
                  filter === key ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100 hover:text-slate-800"
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {label}
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${filter === key ? "bg-white/20 text-white" : "bg-slate-100 text-slate-600"}`}>{c}</span>
              </button>
            ))}
          </div>
          <Button variant="ghost" size="sm" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden="true" />
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {error && <p className="px-4 py-2 text-[12px] text-rose-700 bg-rose-50" role="alert">{error}</p>}

        <div className="p-3">
          {filtered.length === 0 ? (
            <EmptyState icon={<Grid3X3 />} title={media.length === 0 ? "No posts yet" : "No posts of this kind"} description={media.length === 0 ? "Posts you publish on Instagram show up here with their numbers." : undefined} />
          ) : (
            <div className="grid grid-cols-1 xs:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
              {filtered.map((item) => (
                <PostCard key={item.id} item={item} onClick={() => setSelected(item)} />
              ))}
            </div>
          )}
        </div>
      </div>

      <AdOnlyList items={adOnly} />

      {selected && <PostDetailPanel item={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

function typeLabel(item: IgMedia) {
  if (item.media_type === "VIDEO") return "Reel"
  if (item.media_type === "CAROUSEL_ALBUM") return "Carousel"
  return "Photo"
}

function PostCard({ item, onClick }: { item: IgMedia; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex min-w-0 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-left transition-shadow hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
      aria-label={`${typeLabel(item)}${item.caption ? `: ${item.caption.slice(0, 60)}` : ""}. Open details`}
    >
      <div className="relative aspect-square w-full bg-slate-100">
        {item.picture ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={item.picture} alt="" width={320} height={320} loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <div className="h-full w-full flex items-center justify-center" aria-hidden="true">
            <ImageLucide className="h-7 w-7 text-slate-300" />
          </div>
        )}
        <div className="absolute left-2 top-2 flex flex-wrap gap-1">
          {item.media_type !== "IMAGE" && item.media_type && (
            <span className="flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-[10.5px] font-semibold text-white">
              {item.media_type === "VIDEO" ? <Film className="h-3 w-3" aria-hidden="true" /> : <Layers className="h-3 w-3" aria-hidden="true" />}
              {typeLabel(item)}
            </span>
          )}
          {item.ad && <AdBadge ad={item.ad} />}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col p-3">
        <p className="line-clamp-2 break-words text-[12.5px] text-slate-700 min-h-[2.4em]">{item.caption ?? <span className="italic text-slate-400">No caption</span>}</p>
        <p className="mt-1 text-[11px] text-slate-500">{ago(item.timestamp)}</p>
        <div className="mt-2 grid grid-cols-3 gap-x-2 gap-y-1.5">
          <MetricCell icon={Heart} label="Likes" value={item.likes} />
          <MetricCell icon={MessageCircle} label="Comments" value={item.comments} />
          <MetricCell icon={Send} label="Shares" value={item.shares} />
          <MetricCell icon={Bookmark} label="Saves" value={item.saves} />
          <MetricCell icon={Play} label="Views" value={item.views} />
          <MetricCell icon={Eye} label="Reach" value={item.reach} />
        </div>
        {item.ad && <AdStrip ad={item.ad} />}
      </div>
    </button>
  )
}

function PostDetailPanel({ item, onClose }: { item: IgMedia; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  // "incl. 15 from ad": Meta's plain counts leave out the boosted copy;
  // the total (as Instagram shows it) is organic + ad.
  const fromAd = (n: number | null | undefined) => (typeof n === "number" && n > 0 ? `Incl. ${n.toLocaleString()} from ad` : null)
  const metrics = [
    { label: "Likes",              value: item.likes,              icon: Heart, note: fromAd(item.likes_from_ad) },
    { label: "Comments",           value: item.comments,           icon: MessageCircle, note: fromAd(item.comments_from_ad) },
    { label: "Reposts",            value: item.reposts ?? null,    icon: Repeat2 },
    { label: "Shares",             value: item.shares,             icon: Send },
    { label: "Saves",              value: item.saves,              icon: Bookmark },
    { label: "Views",              value: item.views,              icon: Play },
    { label: "Reach",              value: item.reach,              icon: Eye },
    { label: "Total interactions", value: item.total_interactions, icon: Users },
  ]

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-4" onClick={onClose}>
      <div
        role="dialog" aria-modal="true" aria-label={`${typeLabel(item)} details`}
        className="relative bg-white rounded-2xl shadow-2xl w-full max-w-[800px] max-h-[92vh] overflow-y-auto overscroll-contain sm:overflow-hidden flex flex-col sm:flex-row"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 z-20 h-8 w-8 rounded-full bg-black/40 hover:bg-black/60 flex items-center justify-center text-white transition-colors"
          aria-label="Close"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>

        <div className="sm:w-[50%] bg-black flex items-center justify-center min-h-[200px] shrink-0">
          {item.picture ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={item.picture} alt="" width={400} height={400} className="max-h-[60vh] sm:max-h-[80vh] w-full object-contain" />
          ) : (
            <div className="flex flex-col items-center gap-3 p-12 text-slate-400">
              <ImageLucide className="h-12 w-12" aria-hidden="true" />
              <span className="text-[12px]">No preview available</span>
            </div>
          )}
        </div>

        <div className="flex-1 flex flex-col sm:overflow-y-auto overscroll-contain min-w-0">
          <div className="px-5 pt-5 pb-4 border-b border-slate-100 space-y-2">
            <div className="flex items-center gap-2 flex-wrap pr-8">
              <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700">{typeLabel(item)}</span>
              {item.ad && <AdBadge ad={item.ad} />}
              <span className="text-[11px] text-slate-500">{ago(item.timestamp)}</span>
            </div>
            {item.caption ? (
              <p className="text-[13px] text-slate-700 leading-relaxed line-clamp-6 break-words whitespace-pre-line">{item.caption}</p>
            ) : (
              <p className="text-[12px] text-slate-400 italic">No caption</p>
            )}
            {item.permalink && (
              <a href={safeHref(item.permalink)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-[12px] text-[#C13584] font-semibold hover:underline">
                <ExternalLink className="h-3 w-3" aria-hidden="true" /> View on Instagram
              </a>
            )}
          </div>

          <div className="px-5 py-4 border-b border-slate-100">
            <p className="text-[12px] font-semibold text-slate-600 mb-2">Numbers from Meta</p>
            <div className="grid grid-cols-2 gap-2">
              {metrics.map(({ label, value, icon: Icon, ...rest }) => {
                const note = "note" in rest ? rest.note : null
                return (
                  <div key={label} className="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 min-w-0">
                    <Icon className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className={`text-[15px] font-bold leading-none tabular-nums ${typeof value === "number" ? "text-slate-900" : "text-slate-400"}`}>{count(value)}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">{label}</p>
                      {note && <p className="text-[10.5px] text-amber-700 mt-0.5">{note}</p>}
                    </div>
                  </div>
                )
              })}
            </div>
            {!item.insights && (
              <p className="mt-2 text-[11.5px] text-slate-500">“—” means Meta did not give this number for this post (older posts, or the insights permission is missing).</p>
            )}
          </div>

          {item.ad && (
            <div className="px-5 py-4">
              <AdDetail ad={item.ad} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function Skeleton() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-5 animate-pulse motion-reduce:animate-none" aria-busy="true" aria-label="Loading Instagram">
      <div className="bg-white rounded-2xl border border-slate-200 h-56" />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[...Array(6)].map((_, i) => <div key={i} className="bg-white rounded-xl h-16 border border-slate-200" />)}
      </div>
      <div className="bg-white rounded-2xl border border-slate-200 p-3">
        <div className="grid grid-cols-1 xs:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {[...Array(8)].map((_, i) => <div key={i} className="aspect-[3/4] rounded-xl bg-slate-100" />)}
        </div>
      </div>
    </div>
  )
}

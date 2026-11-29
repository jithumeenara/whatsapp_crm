"use client"

import { useEffect, useState, useRef, useCallback } from "react"
import { SocialInsightsPanel } from "./social-insights-panel"
import { MessageCircle, Share2, Eye, Play, Users, X, ExternalLink, RefreshCw, ThumbsUp, KeyRound, ImageIcon } from "lucide-react"
import type { Socket } from "socket.io-client"
import { connectAccountSocket } from "@/lib/realtime-client"
import { useAuth } from "@/hooks/use-auth"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { safeHref } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import {
  AdBadge, AdDetail, AdOnlyList, AdStrip, count, MetricCell, SocialNotes, total,
  type AdOnlyPost, type AdsInfo, type PostAd,
} from "./post-metrics"

interface FbPage {
  id: string
  name: string
  about: string | null
  followers_count: number | null
  fan_count: number | null
  picture: string | null
  cover: string | null
}

interface Reaction {
  id: string
  name: string
  type: string
}

interface FbPost {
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
  reactions: Reaction[]
  ad: PostAd | null
}

interface FbData {
  page?: FbPage
  posts?: FbPost[]
  permission_required?: boolean
  posts_error?: string | null
  insights_note?: string | null
  ads?: AdsInfo
  ad_only?: AdOnlyPost[]
}

const REACTION_EMOJI: Record<string, string> = {
  LIKE: "👍", LOVE: "❤️", CARE: "🤗", HAHA: "😂", WOW: "😮", SAD: "😢", ANGRY: "😡",
}

function timeAgo(ts: string | null): string {
  if (!ts) return ""
  const t = new Date(ts).getTime()
  if (!Number.isFinite(t)) return ""
  const diff = Date.now() - t
  const d = Math.floor(diff / 86400000)
  const h = Math.floor(diff / 3600000)
  const m = Math.max(0, Math.floor(diff / 60000))
  if (d > 30) return new Date(ts).toLocaleDateString()
  if (d > 0)  return `${d}d ago`
  if (h > 0)  return `${h}h ago`
  return `${m}m ago`
}

export function FacebookTab() {
  const [loading, setLoading]       = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError]           = useState<string | null>(null)
  const [data, setData]             = useState<FbData | null>(null)
  const [selected, setSelected]     = useState<FbPost | null>(null)
  const { accountId } = useAuth()
  const socketRef = useRef<Socket | null>(null)
  const loadSeq = useRef(0)

  const load = useCallback(async (refresh = false) => {
    const seq = ++loadSeq.current
    if (refresh) setRefreshing(true); else setLoading(true)
    setError(null)
    try {
      // Each post's insights are separate Meta calls: give it a minute.
      const res = await apiFetch(`/api/social/facebook${refresh ? "?refresh=1" : ""}`, { timeoutMs: 60_000 })
      const body = await res.json() as FbData
      if (seq !== loadSeq.current) return
      setData(body)
    } catch (err) {
      console.error("[facebook tab] load failed:", err)
      if (seq !== loadSeq.current) return
      setError(errorText(err, "Could not load Facebook posts."))
    } finally {
      if (seq === loadSeq.current) { setLoading(false); setRefreshing(false) }
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // New likes / comments arrive over the socket: refresh (the server keeps
  // a one-minute floor, so a burst of events does not hammer Meta).
  useEffect(() => {
    if (!accountId) return
    const socket = connectAccountSocket()
    socketRef.current = socket

    const handleJoin = () => socket.emit("join_account", accountId)
    if (socket.connected) handleJoin()
    socket.on("connect", handleJoin)
    // A busy post sends many events: refresh at most once every 30 seconds.
    let last = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const onFeed = () => {
      if (timer) return
      const wait = Math.max(0, last + 30_000 - Date.now())
      timer = setTimeout(() => { timer = null; last = Date.now(); void load(true) }, wait)
    }
    socket.on("facebook_feed_update", onFeed)

    return () => {
      socket.off("connect", handleJoin)
      if (timer) clearTimeout(timer)
      socket.off("facebook_feed_update", onFeed)
      socket.disconnect()
    }
  }, [accountId, load])

  if (loading && !data) return <FacebookSkeleton />

  if (error && !data) return (
    <div className="flex flex-col items-center justify-center h-80 gap-3 px-4">
      <div className="h-12 w-12 rounded-full bg-rose-50 flex items-center justify-center" aria-hidden="true">
        <X className="h-6 w-6 text-rose-500" />
      </div>
      <p className="text-[14px] text-slate-700 font-medium text-center">{error}</p>
      <p className="text-[12px] text-slate-500 text-center">Make sure your Facebook Page is connected in Settings.</p>
      <Button variant="outline" onClick={() => void load()} className="mt-1">
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
      </Button>
    </div>
  )

  const page = data?.page
  if (!page) return null
  const posts = data?.posts ?? []
  const pageInitial = (page.name || "F").charAt(0).toUpperCase()

  // pages_read_engagement missing: the Page name + how to fix it.
  if (data?.permission_required) {
    return (
      <div className="p-4 sm:p-6 space-y-5">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-6 flex flex-wrap items-center gap-4">
          <div className="h-14 w-14 rounded-full bg-[#1877F2] flex items-center justify-center shrink-0 shadow-md" aria-hidden="true">
            <span className="text-2xl font-bold text-white">{pageInitial}</span>
          </div>
          <div className="min-w-0">
            <h2 className="text-[17px] font-bold text-slate-900 break-words">{page.name}</h2>
            <p className="text-[12px] text-slate-500 mt-0.5">Page ID: {page.id}</p>
          </div>
          <a
            href={`https://facebook.com/${encodeURIComponent(page.id)}`}
            target="_blank" rel="noopener noreferrer"
            className="sm:ml-auto flex items-center gap-1.5 rounded-lg bg-[#1877F2] hover:bg-[#1565C0] px-4 py-2 text-[12px] font-semibold text-white shadow-sm transition-colors"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /> Open page
          </a>
        </div>

        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 sm:p-6 space-y-4">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 rounded-full bg-amber-100 flex items-center justify-center shrink-0 mt-0.5" aria-hidden="true">
              <KeyRound className="h-4 w-4 text-amber-800" />
            </div>
            <div className="min-w-0">
              <h3 className="text-[14px] font-bold text-amber-900">The pages_read_engagement permission is needed</h3>
              <p className="text-[13px] text-amber-800 mt-1 leading-relaxed">
                To show posts and their numbers, your Meta app needs the <strong>pages_read_engagement</strong> permission.
                Messenger messaging still works; only this view is limited.
              </p>
            </div>
          </div>

          <div className="bg-white/70 rounded-xl border border-amber-200 p-4 space-y-3">
            <p className="text-[12px] font-bold text-amber-900">How to fix it</p>
            <ol className="space-y-2 text-[13px] text-amber-800 list-decimal pl-5">
              <li>Go to <strong>Meta for Developers</strong> → your app → <strong>App review → Permissions and features</strong>.</li>
              <li>Find <strong>pages_read_engagement</strong> and request access (or add it for development).</li>
              <li>In development mode the permission works at once for app admins.</li>
              <li>Reconnect the Page in <strong>Settings → Channels</strong> so the connection includes the new permission.</li>
              <li>Come back here and press Try again.</li>
            </ol>
          </div>

          <Button variant="outline" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Try again
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="p-4 sm:p-6 space-y-5">
      <SocialInsightsPanel channel="facebook" />

      {/* Page profile card */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        {page.cover ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={page.cover} alt="" width={1200} height={96} className="h-24 w-full object-cover" />
        ) : (
          <div className="h-24 bg-gradient-to-r from-[#1877F2] to-[#42a5f5]" aria-hidden="true" />
        )}
        <div className="px-4 sm:px-6 pb-5">
          <div className="flex flex-wrap items-end gap-3 -mt-10 mb-4">
            {page.picture ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={page.picture} alt="" width={80} height={80} className="h-20 w-20 shrink-0 rounded-full border-4 border-white object-cover shadow-md" />
            ) : (
              <div className="h-20 w-20 shrink-0 rounded-full border-4 border-white bg-[#1877F2] flex items-center justify-center shadow-md" aria-hidden="true">
                <span className="text-2xl font-bold text-white">{pageInitial}</span>
              </div>
            )}
            <div className="pb-1 flex-1 min-w-[10rem]">
              <h2 className="text-[17px] font-bold text-slate-900 break-words">{page.name}</h2>
              {page.about && <p className="text-[12px] text-slate-600 mt-0.5 line-clamp-2 break-words">{page.about}</p>}
            </div>
            <a
              href={`https://facebook.com/${encodeURIComponent(page.id)}`}
              target="_blank" rel="noopener noreferrer"
              className="mb-1 flex items-center gap-1.5 rounded-lg bg-[#1877F2] hover:bg-[#1565C0] px-4 py-2 text-[12px] font-semibold text-white shadow-sm transition-colors"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /> Open page
            </a>
          </div>

          <div className="grid grid-cols-2 divide-x divide-slate-100 rounded-xl bg-slate-50 border border-slate-100">
            {[
              { label: "Followers", value: page.followers_count, icon: Users },
              { label: "Page likes", value: page.fan_count,      icon: ThumbsUp },
            ].map(({ label, value, icon: Icon }) => (
              <div key={label} className="flex flex-col items-center py-3 gap-0.5">
                <Icon className="h-4 w-4 text-slate-400 mb-0.5" aria-hidden="true" />
                <span className="text-[15px] font-bold text-slate-900 tabular-nums">{count(value)}</span>
                <span className="text-[11px] text-slate-500 font-medium">{label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Totals across the posts listed: only the numbers Meta gave are added up */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[
          { label: "Views",     value: total(posts, p => p.views),    icon: Play },
          { label: "Reach",     value: total(posts, p => p.reach),    icon: Eye },
          { label: "Reactions", value: total(posts, p => p.likes),    icon: ThumbsUp },
          { label: "Comments",  value: total(posts, p => p.comments), icon: MessageCircle },
          { label: "Shares",    value: total(posts, p => p.shares),   icon: Share2 },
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

      {/* Posts list */}
      <div>
        <div className="flex items-center justify-between gap-2 mb-3">
          <h3 className="text-[14px] font-semibold text-slate-800">Recent posts</h3>
          <Button variant="ghost" size="sm" onClick={() => void load(true)} disabled={refreshing}>
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin motion-reduce:animate-none" : ""}`} aria-hidden="true" />
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {error && <p className="mb-3 rounded-lg px-3 py-2 text-[12px] text-rose-700 bg-rose-50" role="alert">{error}</p>}

        <div className="space-y-3">
          {posts.map((post) => (
            <FbPostCard key={post.id} post={post} onClick={() => setSelected(post)} />
          ))}
          {posts.length === 0 && !data?.posts_error && (
            <EmptyState icon={<ImageIcon />} title="No posts yet" description="Posts on your Page show up here with their numbers." className="rounded-xl border border-slate-200 bg-white" />
          )}
          {data?.posts_error && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[12px] text-amber-800">
              <span className="font-semibold">Could not load posts: </span>{data.posts_error}
              <span className="block mt-1 text-amber-800">
                Add <strong>pages_read_user_content</strong> in Meta for Developers → Permissions and features, then reconnect the Page.
              </span>
            </div>
          )}
        </div>
      </div>

      <AdOnlyList items={data?.ad_only ?? []} />

      {selected && <FbPostDetailPanel post={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

function FbPostCard({ post, onClick }: { post: FbPost; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full min-w-0 text-left bg-white rounded-xl border border-slate-200 shadow-sm hover:shadow-md transition-shadow p-3 sm:p-4 flex gap-3 sm:gap-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
      aria-label={`Post${post.message ? `: ${post.message.slice(0, 60)}` : ""}. Open details`}
    >
      {post.picture && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={post.picture} alt="" width={80} height={80} loading="lazy" className="h-16 w-16 sm:h-20 sm:w-20 rounded-lg object-cover shrink-0 border border-slate-100" />
      )}
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          {post.ad && <AdBadge ad={post.ad} />}
          <span className="text-[11px] text-slate-500">{timeAgo(post.created_time)}</span>
        </div>
        <p className="mt-1 text-[13px] text-slate-700 line-clamp-2 leading-relaxed break-words">
          {post.message ?? <span className="text-slate-400 italic">No caption</span>}
        </p>
        <div className="mt-2 grid grid-cols-2 sm:grid-cols-5 gap-x-3 gap-y-1.5">
          <MetricCell icon={ThumbsUp} label="Reactions" value={post.likes} />
          <MetricCell icon={MessageCircle} label="Comments" value={post.comments} />
          <MetricCell icon={Share2} label="Shares" value={post.shares} />
          <MetricCell icon={Play} label="Views" value={post.views} />
          <MetricCell icon={Eye} label="Reach" value={post.reach} />
        </div>
        {post.ad && <AdStrip ad={post.ad} />}
      </div>
    </button>
  )
}

function FbPostDetailPanel({ post, onClose }: { post: FbPost; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const reactions = post.reactions ?? []
  const reactionGroups = reactions.reduce<Record<string, number>>((acc, r) => {
    acc[r.type] = (acc[r.type] ?? 0) + 1
    return acc
  }, {})
  const link = post.permalink ?? `https://facebook.com/${encodeURIComponent(post.id)}`

  const metrics = [
    { label: "Reactions", value: post.likes,    icon: ThumbsUp },
    { label: "Comments",  value: post.comments, icon: MessageCircle },
    { label: "Shares",    value: post.shares,   icon: Share2 },
    { label: "Views",     value: post.views,    icon: Play },
    { label: "Reach",     value: post.reach,    icon: Eye },
  ]

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={onClose}>
      <div
        role="dialog" aria-modal="true" aria-label="Post details"
        className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[92vh] overflow-y-auto overscroll-contain"
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" onClick={onClose} className="absolute top-3 right-3 z-10 h-8 w-8 rounded-full bg-white/90 hover:bg-slate-100 shadow flex items-center justify-center transition-colors" aria-label="Close">
          <X className="h-4 w-4 text-slate-700" aria-hidden="true" />
        </button>

        {post.picture && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={post.picture} alt="" width={672} height={288} className="w-full max-h-72 object-cover rounded-t-2xl" />
        )}

        <div className="p-5 sm:p-6 space-y-5">
          <div className="pr-8">
            <p className="text-[13px] text-slate-700 leading-relaxed break-words whitespace-pre-line">{post.message ?? <span className="text-slate-400 italic">No caption</span>}</p>
            <div className="flex flex-wrap items-center gap-3 mt-2">
              {post.ad && <AdBadge ad={post.ad} />}
              <span className="text-[11px] text-slate-500">{timeAgo(post.created_time)}</span>
              <a href={safeHref(link)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[12px] text-[#1877F2] font-medium hover:underline">
                <ExternalLink className="h-3 w-3" aria-hidden="true" /> View on Facebook
              </a>
            </div>
          </div>

          <div>
            <p className="text-[12px] font-semibold text-slate-600 mb-2">Numbers from Meta</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {metrics.map(({ label, value, icon: Icon }) => (
                <div key={label} className="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 min-w-0">
                  <Icon className="h-4 w-4 text-slate-400 shrink-0" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className={`text-[14px] font-bold tabular-nums ${typeof value === "number" ? "text-slate-900" : "text-slate-400"}`}>{count(value)}</p>
                    <p className="text-[11px] text-slate-500">{label}</p>
                  </div>
                </div>
              ))}
            </div>
            {!post.insights && (
              <p className="mt-2 text-[11.5px] text-slate-500">“—” means Meta did not give this number for this post (the read_insights permission may be missing).</p>
            )}
          </div>

          {post.ad && <AdDetail ad={post.ad} />}

          {reactions.length > 0 && (
            <div>
              <p className="text-[12px] font-semibold text-slate-600 mb-2">
                Who reacted{reactions.length >= 50 ? " (first 50)" : ""}
              </p>
              <div className="flex flex-wrap gap-2 mb-3">
                {Object.entries(reactionGroups).map(([type, n]) => (
                  <span key={type} className="flex items-center gap-1 rounded-full bg-slate-100 px-3 py-1 text-[12px] font-semibold text-slate-700">
                    <span aria-hidden="true">{REACTION_EMOJI[type] ?? "👍"}</span>
                    <span className="sr-only">{type.toLowerCase()}</span> {n}
                  </span>
                ))}
              </div>
              <ul className="max-h-48 overflow-y-auto overscroll-contain space-y-2 rounded-xl border border-slate-100 p-3">
                {reactions.map((r) => (
                  <li key={r.id} className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-full bg-slate-200 flex items-center justify-center text-[11px] font-bold text-slate-600 shrink-0" aria-hidden="true">
                      {(r.name || "?").charAt(0).toUpperCase()}
                    </div>
                    <span className="text-[12px] text-slate-700 font-medium flex-1 truncate">{r.name}</span>
                    <span className="text-[14px]" aria-label={r.type.toLowerCase()}>{REACTION_EMOJI[r.type] ?? "👍"}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function FacebookSkeleton() {
  return (
    <div className="p-4 sm:p-6 space-y-5 animate-pulse motion-reduce:animate-none" aria-busy="true" aria-label="Loading Facebook">
      <div className="bg-white rounded-2xl border border-slate-200 h-48" />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[...Array(5)].map((_, i) => <div key={i} className="bg-white rounded-xl h-16 border border-slate-200" />)}
      </div>
      <div className="space-y-3">
        {[...Array(5)].map((_, i) => <div key={i} className="bg-white rounded-xl h-24 border border-slate-200" />)}
      </div>
    </div>
  )
}

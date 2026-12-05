"use client"

/**
 * Comments — Instagram and Facebook comments as a feed of cards
 * (docs/plans/comments-inbox-plan.md, the user's reference design):
 *  - KPI cards with 7-day sparklines and what changed;
 *  - tabs, search, channel / sort, chips and keyboard hints;
 *  - one card per comment: channel, waiting time, AI reading, the post it
 *    is on (thumbnail + caption), who wrote it, the comment, replies and
 *    every action — the reply box opens inside the card;
 *  - on the right, for the chosen comment: the post (picture, real likes /
 *    comments / shares / views from Meta), the commenter (picture,
 *    followers, since, interactions — as far as Meta shares them) and
 *    the AI read.
 * Keyboard: j/k move, r reply, p private, e done, h hide, l lead, x select,
 * / search, ? help, Esc leave the box (can be turned off in settings).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import {
  Gift, ListOrdered, EyeOff, Eye, Trash2, Send, MessageCircle, Check, RotateCcw, Loader2, MessagesSquare, Sparkles, AtSign,
  UserPlus, MessageSquareOff, Search, Languages, Keyboard, Heart, Megaphone, HelpCircle, Bookmark, X, Plus, Settings2,
  Undo2, ImageIcon, BadgeCheck, Clock, Smile, ShieldOff, Share2, Eye as Views, Users, CalendarDays, History, ArrowUpRight,
  TrendingUp, TrendingDown, ChevronRight, FileText,
} from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { everyWhileVisible } from "@/lib/visible-interval"
import { useAuth } from "@/hooks/use-auth"
import { hasMinRole, isAccountRole } from "@/lib/auth/roles"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { EmptyState } from "@/components/ui/empty-state"
import { FacebookIcon, InstagramIcon } from "@/components/icons/brand-icons"
import { CommentsSettings } from "./comments-settings"
import { CommentsQueuePanel } from "./comments-queue"
import { GiveawaysPanel } from "./giveaways"

interface CommentItem {
  id: string
  channel: "instagram" | "facebook"
  kind: "comment" | "mention"
  is_reply: boolean
  post_id: string | null
  post_caption: string | null
  post_link: string | null
  post_media_url: string | null
  post_likes: number | null
  post_comments: number | null
  from_name: string | null
  from_username: string | null
  contact_id: string | null
  text: string | null
  commented_at: string
  is_hidden: boolean
  hidden_by_rule: string | null
  status: "open" | "done"
  is_ad: boolean
  sentiment: string | null
  intent: string | null
  lang: string | null
  ai_confidence: number | null
  ai_reason: string | null
  assigned_to: string | null
  assigned_name: string | null
  replying_name: string | null
  first_response_at: string | null
  labels: string[]
  private_replied: boolean
  can_private_reply: boolean
  replies: Array<{ text: string; at: string | null; by: string | null }>
}
interface Counts { open: number; done: number; hidden: number; all: number; instagram: number; facebook: number }
interface Stats {
  awaiting: number; oldest_waiting_at: string | null; median_first_min: number | null; questions: number | null
  hidden_rules: number | null; hidden_team: number | null; negative: number | null; daily: Array<{ day: string; comments: number }>
  median_first_min_prev?: number | null; answered_last_hour?: number | null; positive_pct?: number | null; positive_pct_prev?: number | null
}
interface SavedReply { id: string; title: string; body: string; personal: boolean }
interface Commenter {
  source: "messaged" | "business_account" | "none"
  profile: { name: string | null; username: string | null; picture: string | null; followers: number | null; follows_you: boolean | null; you_follow: boolean | null; verified: boolean | null } | null
  bio: string | null
  posts: number | null
  comments_on_our_posts: number
  first_comment_at: string | null
  contact_id: string | null
}
interface PostStats {
  picture: string | null; caption: string | null; permalink: string | null; posted_at: string | null; media_type: string | null
  likes: number | null; comments: number | null; shares: number | null; views: number | null; saves: number | null; reach: number | null
}
interface Settings { sla_minutes: number; ai_read: boolean; shortcuts: boolean }

type Tab = "open" | "done" | "hidden" | "all"
type Chip = "" | "questions" | "ads" | "mine" | "unassigned"
type Channel = "" | "instagram" | "facebook"

const CHANNEL_LABEL = { instagram: "Instagram", facebook: "Facebook" } as const
const MARK_DONE_KEY = "comments.markDone"

function cn(...c: Array<string | false | null | undefined>) { return c.filter(Boolean).join(" ") }

function ago(iso: string | null, now: number): string {
  if (!iso) return ""
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000))
  if (m < 1) return "just now"
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  return `${d} d ago`
}
const shortDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "")
const compact = (n: number | null | undefined) => {
  if (n == null) return "—"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`
  return n.toLocaleString("en-IN")
}

/** Waiting colour against the reply target: slate, amber past half, rose past it. */
function waitTone(c: CommentItem, slaMin: number, now: number): string {
  if (c.status !== "open" || c.first_response_at) return "text-slate-500"
  const m = (now - new Date(c.commented_at).getTime()) / 60000
  if (m >= slaMin) return "text-rose-700 font-semibold"
  if (m >= slaMin / 2) return "text-amber-800 font-semibold"
  return "text-slate-500"
}

const isQuestion = (c: CommentItem) => c.intent === "question" || (c.text ?? "").includes("?")
const name = (c: CommentItem) => c.from_name || (c.from_username ? `@${c.from_username}` : "Someone")
const initials = (s: string) => s.replace(/^@/, "").split(/[\s._]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?"
const isMalayalam = (t: string | null) => /[ഀ-ൿ]/.test(t ?? "")
/** A copy of the set with this id added or removed. */
function toggled(set: Set<string>, id: string): Set<string> {
  const next = new Set(set)
  if (next.has(id)) {
    next.delete(id)
  } else {
    next.add(id)
  }
  return next
}

function Sparkline({ points, label, tone }: { points: number[]; label: string; tone: string }) {
  const max = Math.max(1, ...points)
  const d = points.map((p, i) => `${(i / Math.max(1, points.length - 1)) * 80},${22 - (p / max) * 20}`).join(" ")
  return (
    <svg viewBox="0 0 80 24" className={cn("h-6 w-20", tone)} role="img" aria-label={label}>
      <polyline points={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

function ChannelBadge({ channel }: { channel: "instagram" | "facebook" }) {
  return channel === "instagram" ? (
    <span className="inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-pink-500 via-fuchsia-500 to-orange-400 px-2.5 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-white">
      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white"><InstagramIcon className="h-2.5 w-2.5" /></span>Instagram
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-2.5 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-white">
      <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white"><FacebookIcon className="h-2.5 w-2.5" /></span>Facebook
    </span>
  )
}

const SENTIMENT_TONE: Record<string, string> = {
  positive: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  negative: "bg-rose-50 text-rose-700 ring-rose-200",
  neutral: "bg-slate-50 text-slate-600 ring-slate-200",
}
const INTENT_TONE = "bg-sky-50 text-sky-700 ring-sky-200"

function ReadChip({ c }: { c: CommentItem }) {
  const label = c.intent === "question" || (!c.sentiment && isQuestion(c)) ? "question" : c.sentiment
  if (!label) return null
  const tone = label === "question" ? INTENT_TONE : SENTIMENT_TONE[label] ?? SENTIMENT_TONE.neutral
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider ring-1", tone)}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />{label}
    </span>
  )
}

export function CommentsInbox() {
  const { accountRole } = useAuth()
  const canModerate = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "supervisor"))
  const canReply = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "agent"))
  const canAdmin = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "admin"))
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Side panels: the private-reply queue (viral-reel guard) and giveaways.
  const [panel, setPanel] = useState<null | "queue" | "giveaways">(null)
  const panelOpenRef = useRef(false)

  // The role is known only in the browser: role-only controls render after mount.
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()

  // Tab, channel, chip, sort and search live in the URL (shareable, survive a reload).
  const pick = <T extends string>(v: string | null, allowed: readonly T[], fallback: T): T => (v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback)
  const [tab, setTab] = useState<Tab>(() => pick(params.get("tab"), ["open", "done", "hidden", "all"] as const, "open"))
  const [channel, setChannel] = useState<Channel>(() => pick(params.get("channel"), ["", "instagram", "facebook"] as const, ""))
  const [chip, setChip] = useState<Chip>(() => pick(params.get("filter"), ["", "questions", "ads", "mine", "unassigned"] as const, ""))
  const [oldest, setOldest] = useState(() => params.get("sort") === "oldest")
  const [search, setSearch] = useState(() => (params.get("q") ?? "").slice(0, 100))
  const [debounced, setDebounced] = useState("")
  const [items, setItems] = useState<CommentItem[]>([])
  const [counts, setCounts] = useState<Counts | null>(null)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(params.get("c"))
  const [openComposer, setOpenComposer] = useState<{ id: string; mode: "reply" | "private" } | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [stats, setStats] = useState<Stats | null>(null)
  const [settings, setSettings] = useState<Settings>({ sla_minutes: 120, ai_read: false, shortcuts: true })
  const [saved, setSaved] = useState<SavedReply[]>([])
  const [helpOpen, setHelpOpen] = useState(false)
  // Keyboard shortcuts pause while any dialog or side panel is open.
  useEffect(() => { panelOpenRef.current = Boolean(panel || settingsOpen || helpOpen) }, [panel, settingsOpen, helpOpen])
  const [now, setNow] = useState(() => Date.now())
  const loadSeq = useRef(0)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 300); return () => clearTimeout(t) }, [search])
  useEffect(() => everyWhileVisible(() => setNow(Date.now()), 60_000), [])

  const load = useCallback(async (opts: { more?: boolean; quiet?: boolean } = {}) => {
    const seq = ++loadSeq.current
    if (!opts.quiet && !opts.more) setLoading(true)
    try {
      const q = new URLSearchParams({ status: tab })
      if (channel) q.set("channel", channel)
      if (chip) q.set("filter", chip)
      if (oldest) q.set("sort", "oldest")
      if (debounced.length >= 2) q.set("q", debounced)
      if (opts.more && nextOffset) q.set("offset", String(nextOffset))
      const body = (await (await apiFetch(`/api/social/comments?${q}`)).json()) as { comments?: CommentItem[]; counts?: Counts | null; next_offset?: number | null }
      if (seq !== loadSeq.current) return
      const list = Array.isArray(body.comments) ? body.comments : []
      setItems((prev) => (opts.more ? [...prev, ...list.filter((c) => !prev.some((p) => p.id === c.id))] : list))
      setCounts(body.counts ?? null)
      setNextOffset(body.next_offset ?? null)
      setFailed(false)
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error("[comments] load failed:", err)
      if (!opts.quiet) { setFailed(true); toast.error(errorText(err, "Could not load comments.")) }
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [tab, channel, chip, oldest, debounced, nextOffset])

  // Write the filters back to the URL (no new history entry, no scroll).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const set = (k: string, v: string) => { if (v) q.set(k, v); else q.delete(k) }
    set("tab", tab === "open" ? "" : tab)
    set("channel", channel)
    set("filter", chip)
    set("sort", oldest ? "oldest" : "")
    set("q", debounced)
    const next = q.toString()
    if (next !== window.location.search.replace(/^\?/, "")) router.replace(`${pathname}${next ? `?${next}` : ""}`, { scroll: false })
  }, [tab, channel, chip, oldest, debounced, pathname, router])

  const loadRef = useRef(load)
  useEffect(() => { loadRef.current = load }, [load])
  useEffect(() => { void loadRef.current() }, [tab, channel, chip, oldest, debounced])

  const loadStats = useCallback(async () => {
    try { setStats((await (await apiFetch("/api/social/comments/stats")).json()) as Stats) } catch (err) { console.warn("[comments] stats:", err) }
  }, [])
  const loadSettings = useCallback(() => {
    apiFetch("/api/social/comments/settings").then((r) => r.json()).then((s: Settings) => setSettings(s)).catch((e) => console.warn("[comments] settings:", e))
  }, [])
  useEffect(() => {
    void loadStats()
    loadSettings()
    apiFetch("/api/social/comments/saved-replies").then((r) => r.json()).then((d: { replies?: SavedReply[] }) => setSaved(Array.isArray(d.replies) ? d.replies : [])).catch((e) => console.warn("[comments] saved replies:", e))
  }, [loadStats, loadSettings])
  // Quiet refresh while visible — not while someone is typing a reply.
  const pagedRef = useRef(false)
  useEffect(() => { pagedRef.current = items.length > 50 }, [items.length])
  useEffect(() => everyWhileVisible(() => {
    if (openComposer) return
    // After "Load older" a quiet refresh would cut the list back to page one.
    if (!pagedRef.current) void loadRef.current({ quiet: true })
    void loadStats()
  }, 20_000), [loadStats, openComposer])

  const refresh = useCallback(() => { void loadRef.current({ quiet: true }); void loadStats() }, [loadStats])

  const selected = useMemo(() => items.find((c) => c.id === selectedId) ?? items[0] ?? null, [items, selectedId])
  const index = selected ? items.findIndex((c) => c.id === selected.id) : -1

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    const q = new URLSearchParams(window.location.search)
    if (id) q.set("c", id); else q.delete("c")
    router.replace(`${pathname}${q.toString() ? `?${q}` : ""}`, { scroll: false })
  }, [router, pathname])

  const move = useCallback((step: number) => {
    if (items.length === 0) return
    const i = index < 0 ? 0 : Math.min(items.length - 1, Math.max(0, index + step))
    select(items[i].id)
    document.getElementById(`ccard-${items[i].id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [items, index, select])

  /** After "done": out of "To answer", and the next comment is chosen. */
  const afterDone = useCallback((id: string) => {
    const i = items.findIndex((c) => c.id === id)
    const next = items[i + 1] ?? items[i - 1] ?? null
    if (tab === "open") setItems((prev) => prev.filter((c) => c.id !== id))
    setOpenComposer(null)
    select(next?.id ?? null)
    refresh()
  }, [items, tab, select, refresh])

  const actions = useRef(new Map<string, (key: string) => void>())

  // Keyboard shortcuts (never inside a text box; can be turned off in settings).
  useEffect(() => {
    if (!settings.shortcuts) return
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null
      const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)
      // A dialog or side panel is open: keys belong to it, not to the comments behind.
      if (typing || e.metaKey || e.ctrlKey || e.altKey || panelOpenRef.current) return
      const k = e.key
      if (k === "j") { e.preventDefault(); move(1) }
      else if (k === "k") { e.preventDefault(); move(-1) }
      else if (k === "/") { e.preventDefault(); searchRef.current?.focus() }
      else if (k === "?") { e.preventDefault(); setHelpOpen((v) => !v) }
      else if (k === "x" && selected) { e.preventDefault(); setChecked((prev) => toggled(prev, selected.id)) }
      else if (selected && canReply && k === "r") { e.preventDefault(); setOpenComposer({ id: selected.id, mode: "reply" }) }
      else if (selected && canReply && k === "p" && selected.can_private_reply) { e.preventDefault(); setOpenComposer({ id: selected.id, mode: "private" }) }
      else if (selected && canReply && k === "e") { e.preventDefault(); actions.current.get(selected.id)?.("status") }
      else if (selected && canModerate && k === "h") { e.preventDefault(); actions.current.get(selected.id)?.("hide") }
      else if (selected && canReply && k === "l") { e.preventDefault(); actions.current.get(selected.id)?.("lead") }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [settings.shortcuts, move, selected, canReply, canModerate])

  const [bulkBusy, setBulkBusy] = useState(false)
  async function bulk(action: "done" | "open" | "assign", extra: Record<string, unknown> = {}) {
    const ids = [...checked]
    if (ids.length === 0 || bulkBusy) return
    setBulkBusy(true)
    try {
      await apiFetch("/api/social/comments/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, action, ...extra }) })
      toast.success(`${ids.length} comment${ids.length === 1 ? "" : "s"} updated.`)
      setChecked(new Set())
      refresh()
    } catch (err) {
      console.error("[comments] bulk failed:", err)
      toast.error(errorText(err, "Could not update those comments."))
    } finally {
      setBulkBusy(false)
    }
  }

  const tabs: Array<{ key: Tab; label: string; n: number | undefined }> = [
    { key: "open", label: "To answer", n: counts?.open },
    { key: "done", label: "Done", n: counts?.done },
    { key: "hidden", label: "Hidden", n: counts?.hidden },
    { key: "all", label: "All", n: counts?.all },
  ]
  const series = stats?.daily.map((d) => d.comments) ?? []
  const allChecked = items.length > 0 && items.every((c) => checked.has(c.id))

  // KPI cards, each with what changed.
  const firstMin = stats?.median_first_min ?? null
  const firstPrev = stats?.median_first_min_prev ?? null
  const faster = firstMin != null && firstPrev != null ? firstPrev - firstMin : null
  const posDelta = stats?.positive_pct != null && stats?.positive_pct_prev != null ? stats.positive_pct - stats.positive_pct_prev : null
  const hiddenTotal = stats?.hidden_rules != null ? (stats.hidden_rules ?? 0) + (stats.hidden_team ?? 0) : null
  const kpis = [
    { label: "Awaiting reply", value: stats ? String(stats.awaiting) : "—", unit: "comments", icon: MessageCircle, tint: "bg-indigo-50 text-indigo-600", spark: "text-indigo-400",
      note: stats?.answered_last_hour != null ? `${stats.answered_last_hour} answered in the last hour` : stats?.oldest_waiting_at ? `oldest ${ago(stats.oldest_waiting_at, now)}` : "", good: true },
    { label: "Avg. first response", value: firstMin == null ? "—" : firstMin < 60 ? String(firstMin) : String(Math.round(firstMin / 60)), unit: firstMin == null ? "" : firstMin < 60 ? "min" : "h", icon: Clock, tint: "bg-emerald-50 text-emerald-600", spark: "text-emerald-400",
      note: faster == null ? "last 7 days" : faster >= 0 ? `${faster} min faster than last week` : `${-faster} min slower than last week`, good: faster == null || faster >= 0 },
    { label: "Positive sentiment", value: stats?.positive_pct != null ? String(stats.positive_pct) : "—", unit: stats?.positive_pct != null ? "%" : "", icon: Smile, tint: "bg-rose-50 text-rose-500", spark: "text-rose-400",
      note: !settings.ai_read ? "Turn on AI read in Rules & settings" : posDelta == null ? "last 7 days" : `${posDelta >= 0 ? "+" : ""}${posDelta} pts vs last week`, good: posDelta == null || posDelta >= 0 },
    { label: "Hidden as spam", value: hiddenTotal == null ? "—" : String(hiddenTotal), unit: "this week", icon: ShieldOff, tint: "bg-amber-50 text-amber-600", spark: "text-amber-400",
      note: hiddenTotal ? `${stats?.hidden_rules ?? 0} by rules · ${stats?.hidden_team ?? 0} by the team` : "nothing hidden", good: true },
  ]

  return (
    <div className="min-h-full bg-background">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-6">
        <nav aria-label="Breadcrumb" className="text-[12.5px] text-slate-500">Engage <ChevronRight className="inline h-3 w-3" aria-hidden="true" /> <span className="font-semibold text-slate-800">Comments</span></nav>
        {counts && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-emerald-700 ring-1 ring-emerald-200">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />Live · 2 channels
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={() => setHelpOpen(true)} aria-label="Keyboard shortcuts" className="hidden lg:inline-flex"><Keyboard className="h-4 w-4" aria-hidden="true" /></Button>
          <Button variant="ghost" size="sm" onClick={() => setPanel("queue")} aria-label="Private reply queue"><ListOrdered className="h-4 w-4" aria-hidden="true" /><span className="hidden md:inline">Reply queue</span></Button>
          <Button variant="ghost" size="sm" onClick={() => setPanel("giveaways")} aria-label="Giveaways"><Gift className="h-4 w-4" aria-hidden="true" /><span className="hidden md:inline">Giveaways</span></Button>
          {mounted && canAdmin && (
            <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}><Settings2 className="h-4 w-4" aria-hidden="true" /><span className="hidden sm:inline">Rules &amp; settings</span></Button>
          )}
        </div>
      </div>

      <div className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6">
        <div className="flex flex-wrap items-end gap-3">
          <h1 className="text-[26px] font-bold tracking-tight text-slate-900">Comments</h1>
          {counts && <span className="mb-1 rounded-lg bg-indigo-600 px-2 py-0.5 text-[13px] font-bold text-white tabular-nums">{counts.open}</span>}
        </div>
        <p className="mt-1 max-w-2xl text-[13px] text-slate-500">Everything said about your posts on Instagram &amp; Facebook — answered, messaged or moderated in one queue.</p>

        {/* KPI cards */}
        <div className="mt-4 grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
          {kpis.map((k) => (
            <div key={k.label} className="min-w-0 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:p-4">
              <div className="flex items-start justify-between">
                <span className={cn("flex h-9 w-9 items-center justify-center rounded-xl", k.tint)}><k.icon className="h-4 w-4" aria-hidden="true" /></span>
                {series.length > 0 && <Sparkline points={series} tone={cn(k.spark, "hidden sm:block")} label={`New comments per day, last 7 days: ${series.join(", ")}`} />}
              </div>
              <p className="mt-2.5 text-[10px] font-bold uppercase tracking-wider text-slate-500 sm:mt-3 sm:text-[10.5px]">{k.label}</p>
              <p className="mt-0.5 flex items-baseline gap-1"><span className="text-[22px] font-bold text-slate-900 tabular-nums sm:text-[26px]">{k.value}</span><span className="text-[11px] font-semibold uppercase text-slate-500">{k.unit}</span></p>
              {k.note && (
                <p className={cn("mt-0.5 flex items-start gap-1 text-[11px] font-medium sm:text-[11.5px]", k.good ? "text-emerald-700" : "text-amber-800")}>
                  {k.good ? <TrendingUp className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" /> : <TrendingDown className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />}{k.note}
                </p>
              )}
            </div>
          ))}
        </div>

        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
          {/* Feed */}
          <section aria-label="Comments" className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div role="tablist" aria-label="Show" className="scroll-styled flex w-full overflow-x-auto rounded-xl bg-slate-100 p-1 sm:w-auto">
                {tabs.map((t) => (
                  <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => { setTab(t.key); setChecked(new Set()) }}
                    className={cn("flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-[13px] font-semibold", tab === t.key ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-700")}>
                    {t.label}
                    {t.n !== undefined && <span className={cn("rounded-md px-1.5 text-[11px] tabular-nums", tab === t.key ? "bg-indigo-600 text-white" : "bg-slate-200 text-slate-600")}>{t.n}</span>}
                  </button>
                ))}
              </div>
              <div className="relative min-w-[180px] flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
                <label htmlFor="comments-search" className="sr-only">Filter comments</label>
                <input id="comments-search" ref={searchRef} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter comments…"
                  className="h-10 w-full rounded-xl border border-slate-200 bg-white pl-9 pr-9 text-[13px]" autoComplete="off" />
                <kbd className="absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-slate-200 px-1.5 text-[10px] text-slate-400 sm:block">/</kbd>
              </div>
              <label className="sr-only" htmlFor="comments-channel">Channel</label>
              <select id="comments-channel" value={channel} onChange={(e) => setChannel(e.target.value as Channel)} className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-[13px] font-semibold text-slate-700">
                <option value="">All channels{counts ? ` (${counts.instagram + counts.facebook})` : ""}</option>
                <option value="instagram">Instagram{counts ? ` (${counts.instagram})` : ""}</option>
                <option value="facebook">Facebook{counts ? ` (${counts.facebook})` : ""}</option>
              </select>
              <label className="sr-only" htmlFor="comments-sort">Sort</label>
              <select id="comments-sort" value={oldest ? "oldest" : "newest"} onChange={(e) => setOldest(e.target.value === "oldest")} className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-[13px] font-semibold text-slate-700">
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest waiting first</option>
              </select>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {canReply && (
                <label className="flex items-center gap-2 text-[12.5px] text-slate-600">
                  <input type="checkbox" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(items.map((c) => c.id)))} />
                  Select all · {items.length} shown
                </label>
              )}
              <div className="flex flex-wrap gap-1.5">
                {([["questions", "Questions"], ["ads", "Ads"], ["mine", "Mine"], ["unassigned", "Unassigned"]] as const).map(([k, l]) => (
                  <button key={k} type="button" aria-pressed={chip === k} onClick={() => setChip(chip === k ? "" : k)}
                    className={cn("rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold", chip === k ? "border-indigo-500 bg-indigo-50 text-indigo-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50")}>{l}</button>
                ))}
              </div>
              <p className="ml-auto hidden items-center gap-1.5 text-[11.5px] text-slate-500 lg:flex" aria-hidden="true">
                {[["j", ""], ["k", "navigate"], ["r", "reply"], ["e", "done"], ["x", "select"]].map(([key, l]) => (
                  <span key={key} className="flex items-center gap-1"><kbd className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-700 shadow-sm">{key}</kbd>{l}</span>
                ))}
              </p>
            </div>

            {checked.size > 0 && canReply && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-xl border border-indigo-100 bg-indigo-50 px-3 py-2" role="region" aria-label="Selected comments">
                <span className="text-[12.5px] font-semibold text-indigo-800">{checked.size} selected</span>
                <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void bulk("done")}>Done</Button>
                <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void bulk("open")}>To answer</Button>
                {canModerate && <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => void bulk("assign", { user_id: null })}>Unassign</Button>}
                <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())} aria-label="Clear selection"><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>
              </div>
            )}

            <div className="mt-3 space-y-3">
              {loading ? (
                Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-48 animate-pulse rounded-2xl border border-slate-200 bg-white motion-reduce:animate-none" />)
              ) : failed ? (
                <div className="rounded-2xl border border-slate-200 bg-white px-6 py-10 text-center text-[13px] text-slate-500">
                  Couldn&apos;t load comments. <button type="button" className="font-semibold text-slate-900 underline" onClick={() => void load()}>Try again</button>
                </div>
              ) : items.length === 0 ? (
                <EmptyState icon={<MessagesSquare className="h-6 w-6" aria-hidden />}
                  title={tab === "open" && !debounced && !chip ? "All caught up" : "No comments here"}
                  description={tab === "open" && !debounced && !chip ? "New comments on your Instagram account and Facebook Page appear here." : "Try another tab, chip or search."} />
              ) : (
                items.map((c) => (
                  <CommentCard
                    key={c.id}
                    c={c}
                    now={now}
                    slaMin={settings.sla_minutes}
                    selected={c.id === selected?.id}
                    checked={checked.has(c.id)}
                    composer={openComposer?.id === c.id ? openComposer.mode : null}
                    saved={saved}
                    canReply={canReply}
                    canModerate={canModerate}
                    onSelect={() => select(c.id)}
                    onCheck={() => setChecked((prev) => toggled(prev, c.id))}
                    onComposer={(mode) => { select(c.id); setOpenComposer(mode ? { id: c.id, mode } : null) }}
                    onSavedAdd={(r) => setSaved((prev) => [...prev, r])}
                    onChanged={refresh}
                    onDone={afterDone}
                    register={(fn) => { if (fn) actions.current.set(c.id, fn); else actions.current.delete(c.id) }}
                  />
                ))
              )}
              {!loading && nextOffset !== null && (
                <div className="flex justify-center p-2"><Button variant="outline" onClick={() => void load({ more: true })}>Load older</Button></div>
              )}
            </div>
          </section>

          {/* Right rail */}
          <aside aria-label="About the chosen comment" className="hidden lg:block">
            <div className="sticky top-4 space-y-4">
              {selected ? <RightRail key={selected.id} c={selected} canReply={canReply} onChanged={refresh} /> : (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-[13px] text-slate-500">Choose a comment to see its post and who wrote it.</div>
              )}
            </div>
          </aside>
        </div>
      </div>

      {helpOpen && <ShortcutsHelp enabled={settings.shortcuts} onClose={() => setHelpOpen(false)} />}
      {panel && <SidePanel title={panel === "queue" ? "Private reply queue" : "Giveaways"} onClose={() => setPanel(null)}>
        {panel === "queue" ? <CommentsQueuePanel canAct={mounted && canModerate} canEditSettings={mounted && canAdmin} /> : <GiveawaysPanel />}
      </SidePanel>}
      {settingsOpen && <CommentsSettings onClose={() => { setSettingsOpen(false); refresh(); loadSettings() }} />}
    </div>
  )
}

/** A right-hand sheet for the queue and giveaways (full width on a phone). Esc or the backdrop closes it. */
function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="side-panel-title" className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-xl">
        <div className="flex items-center gap-2 border-b border-slate-200 px-5 py-4">
          <h2 id="side-panel-title" className="text-[15px] font-semibold text-slate-900">{title}</h2>
          <Button variant="ghost" size="sm" className="ml-auto" onClick={onClose} aria-label="Close" autoFocus><X className="h-4 w-4" aria-hidden="true" /></Button>
        </div>
        <div className="scroll-styled min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5">{children}</div>
      </div>
    </div>
  )
}

function ShortcutsHelp({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])
  const keys: Array<[string, string]> = [["j / k", "Next / previous comment"], ["r", "Public reply"], ["p", "Private message"], ["e", "Done, then the next comment"], ["h", "Hide or show"], ["l", "Make lead"], ["x", "Select"], ["/", "Search"], ["Ctrl + Enter", "Send"], ["Esc", "Leave the reply box"], ["?", "This list"]]
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="kbd-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl">
        <h2 id="kbd-title" className="text-[15px] font-semibold text-slate-900">Keyboard shortcuts</h2>
        {!enabled && <p className="mt-1 text-[12px] text-amber-800">Shortcuts are turned off for this workspace.</p>}
        <dl className="mt-3 space-y-1.5">
          {keys.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3 text-[12.5px]"><dt><kbd className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px]">{k}</kbd></dt><dd className="text-slate-600">{v}</dd></div>
          ))}
        </dl>
        <Button className="mt-4 w-full" variant="outline" onClick={onClose} autoFocus>Close</Button>
      </div>
    </div>
  )
}

const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

function CommentCard({ c, now, slaMin, selected, checked, composer, saved, canReply, canModerate, onSelect, onCheck, onComposer, onSavedAdd, onChanged, onDone, register }: {
  c: CommentItem; now: number; slaMin: number; selected: boolean; checked: boolean; composer: "reply" | "private" | null; saved: SavedReply[]
  canReply: boolean; canModerate: boolean
  onSelect: () => void; onCheck: () => void; onComposer: (mode: "reply" | "private" | null) => void; onSavedAdd: (r: SavedReply) => void
  onChanged: () => void; onDone: (id: string) => void; register: (fn: ((key: string) => void) | null) => void
}) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmCommentsOff, setConfirmCommentsOff] = useState(false)
  const [translation, setTranslation] = useState<string | null>(null)

  async function act(key: string, url: string, init: RequestInit, done: string, opts: { thenDone?: boolean } = {}) {
    if (busy) return
    setBusy(key)
    try {
      const res = await apiFetch(url, init)
      const body = (await res.json().catch(() => ({}))) as { conversation_id?: string | null }
      toast.success(done, body.conversation_id ? { action: { label: "Open chat", onClick: () => router.push(`/inbox?conversation=${encodeURIComponent(body.conversation_id!)}`) } } : undefined)
      if (opts.thenDone) onDone(c.id); else onChanged()
    } catch (err) {
      console.error(`[comments] ${key} failed:`, err)
      toast.error(errorText(err, "That did not work. Try again."))
    } finally {
      setBusy(null)
    }
  }

  const actByKey = useCallback((key: string) => {
    if (key === "status") void act("status", `/api/social/comments/${c.id}`, json({ status: c.status === "done" ? "open" : "done" }, "PATCH"), c.status === "done" ? "Moved back to answer." : "Marked done.", { thenDone: c.status !== "done" })
    if (key === "hide" && c.kind === "comment") void act("hide", `/api/social/comments/${c.id}/hide`, json({ hidden: !c.is_hidden }), c.is_hidden ? "Comment shown again." : "Comment hidden.")
    if (key === "lead" && c.contact_id) void act("lead", `/api/social/comments/${c.id}/lead`, { method: "POST" }, "Lead created in the lead pool.")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c])
  useEffect(() => { register(actByKey); return () => register(null) }, [register, actByKey])

  async function translate() {
    if (busy || !c.text) return
    setBusy("translate")
    try {
      const res = await apiFetch("/api/messages/translate", json({ text: c.text, target_language: isMalayalam(c.text) ? "English" : "Malayalam" }))
      const body = (await res.json()) as { translated_text?: string }
      setTranslation(typeof body.translated_text === "string" ? body.translated_text : null)
    } catch (err) {
      console.error("[comments] translate failed:", err)
      toast.error(errorText(err, "Could not translate."))
    } finally {
      setBusy(null)
    }
  }

  const who = name(c)
  return (
    <article id={`ccard-${c.id}`} onClick={onSelect} onFocusCapture={() => { if (!selected) onSelect() }}
      className={cn("relative rounded-2xl border bg-white p-4 shadow-sm transition-shadow sm:p-5", selected ? "border-indigo-300 shadow-md ring-1 ring-indigo-200" : "border-slate-200 hover:shadow-md")}>
      {selected && <span className="absolute inset-y-4 left-0 w-1 rounded-r-full bg-indigo-500" aria-hidden="true" />}
      <div className="flex gap-3">
        {canReply && (
          <label className="mt-0.5 shrink-0">
            <span className="sr-only">Select comment from {who}</span>
            <input type="checkbox" checked={checked} onChange={onCheck} className="h-4 w-4" />
          </label>
        )}
        <div className="min-w-0 flex-1">
          {/* Top line */}
          <div className="flex flex-wrap items-center gap-2">
            <ChannelBadge channel={c.channel} />
            <span className={cn("text-[12px]", waitTone(c, slaMin, now))}>{ago(c.commented_at, now)}</span>
            {c.is_ad && <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-amber-800 ring-1 ring-amber-200"><Megaphone className="h-3 w-3" aria-hidden="true" />Ad</span>}
            {c.contact_id && <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-indigo-700 ring-1 ring-indigo-200"><UserPlus className="h-3 w-3" aria-hidden="true" />Contact</span>}
            {c.kind === "mention" && <span className="inline-flex items-center gap-0.5 text-[11.5px] font-semibold text-violet-700"><AtSign className="h-3 w-3" aria-hidden="true" />Mentioned you</span>}
            {c.replying_name && <span className="text-[11.5px] font-medium text-indigo-700">{c.replying_name} is replying…</span>}
            <span className="ml-auto"><ReadChip c={c} /></span>
          </div>

          {/* The post */}
          {(c.post_caption || c.post_media_url || c.post_link) && (
            <button type="button" onClick={onSelect}
              className="mt-3 flex w-full items-center gap-3 rounded-xl border border-slate-100 bg-slate-50/70 p-2.5 text-left hover:bg-slate-100/70">
              {c.post_media_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={c.post_media_url} alt="" width={48} height={48} loading="lazy" referrerPolicy="no-referrer" className="h-12 w-12 shrink-0 rounded-lg object-cover ring-1 ring-slate-200" />
              ) : (
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-white text-slate-400 ring-1 ring-slate-200" aria-hidden="true"><ImageIcon className="h-5 w-5" /></span>
              )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500"><FileText className="h-3 w-3" aria-hidden="true" />{c.kind === "mention" ? "Their post" : "On post"}</span>
                <span lang={isMalayalam(c.post_caption) ? "ml" : undefined} className="mt-0.5 line-clamp-1 break-words text-[12.5px] text-slate-700">{c.post_caption ?? "(no caption)"}</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
            </button>
          )}

          {/* Who + the comment */}
          <div className="mt-3 flex items-start gap-3">
            <span className="relative shrink-0">
              <span className={cn("flex h-11 w-11 items-center justify-center rounded-full text-[13px] font-bold text-white", c.channel === "instagram" ? "bg-gradient-to-br from-violet-500 to-fuchsia-500" : "bg-gradient-to-br from-blue-500 to-indigo-600")} aria-hidden="true">{initials(who)}</span>
              <span className={cn("absolute -bottom-0.5 -right-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-white ring-2 ring-white")} aria-hidden="true">
                {c.channel === "instagram" ? <InstagramIcon className="h-3 w-3" /> : <FacebookIcon className="h-3 w-3" />}
              </span>
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 break-all text-[14px] [overflow-wrap:anywhere]">
                {c.contact_id ? <Link href={`/contacts?open=${encodeURIComponent(c.contact_id)}`} onClick={(e) => e.stopPropagation()} className="font-semibold text-slate-900 hover:underline">{who}</Link> : <span className="font-semibold text-slate-900">{who}</span>}
                {c.from_username && c.from_name && <span className="text-[12.5px] text-slate-500">@{c.from_username}</span>}
                {c.assigned_name && <span className="text-[11.5px] text-slate-500">· assigned to {c.assigned_name}</span>}
              </p>
              <p lang={isMalayalam(c.text) ? "ml" : undefined} className="mt-0.5 whitespace-pre-wrap break-words text-[14.5px] leading-relaxed text-slate-800">{c.text ?? ""}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {c.text && (
                  <button type="button" onClick={() => void translate()} disabled={busy !== null} className="inline-flex items-center gap-1 text-[11.5px] font-medium text-slate-500 hover:text-slate-800">
                    {busy === "translate" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Languages className="h-3 w-3" aria-hidden="true" />}Translate
                  </button>
                )}
                {isQuestion(c) && <span className="inline-flex items-center gap-0.5 text-[11.5px] text-amber-800"><HelpCircle className="h-3 w-3" aria-hidden="true" />Question</span>}
                {c.is_hidden && <span className="text-[11.5px] font-medium text-amber-800">Hidden{c.hidden_by_rule ? ` by rule “${c.hidden_by_rule}”` : ""}</span>}
                {c.private_replied && <span className="text-[11.5px] font-medium text-emerald-700">Private message sent</span>}
                {c.labels.map((l) => <span key={l} className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">{l}</span>)}
              </div>
              {translation && <p className="mt-1.5 whitespace-pre-wrap break-words rounded-lg bg-slate-50 px-3 py-2 text-[13px] text-slate-700">{translation}</p>}
              {c.replies.length > 0 && (
                <ul className="mt-2 space-y-1 border-l-2 border-slate-200 pl-3">
                  {c.replies.map((r, i) => <li key={`${r.at ?? ""}-${i}-${r.text.slice(0, 16)}`} className="whitespace-pre-wrap break-words text-[13px] text-slate-600"><span className="font-medium text-slate-700">You: </span>{r.text}</li>)}
                </ul>
              )}
            </div>
          </div>

          {/* Actions */}
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
            {canReply && <Button size="sm" variant={composer === "reply" ? "secondary" : "outline"} onClick={() => onComposer(composer === "reply" ? null : "reply")}><MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />Reply</Button>}
            {canReply && c.can_private_reply && <Button size="sm" variant={composer === "private" ? "secondary" : "outline"} onClick={() => onComposer(composer === "private" ? null : "private")}><Send className="h-3.5 w-3.5" aria-hidden="true" />Private reply</Button>}
            {canReply && c.contact_id && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => actByKey("lead")}><UserPlus className="h-3.5 w-3.5" aria-hidden="true" />Make lead</Button>}
            {canReply && (
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => actByKey("status")}>
                {c.status === "done" ? <><RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />To answer</> : <><Check className="h-3.5 w-3.5" aria-hidden="true" />Done</>}
              </Button>
            )}
            {canModerate && c.kind === "comment" && c.channel === "instagram" && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => setConfirmCommentsOff(true)}><MessageSquareOff className="h-3.5 w-3.5" aria-hidden="true" />Comments off</Button>}
            {canModerate && c.kind === "comment" && (
              c.is_hidden && c.hidden_by_rule
                ? <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("undo", `/api/social/comments/${c.id}`, json({ undo_rule_hide: true }, "PATCH"), "Rule undone — the comment shows again.")}><Undo2 className="h-3.5 w-3.5" aria-hidden="true" />Undo rule</Button>
                : <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => actByKey("hide")}>{c.is_hidden ? <><Eye className="h-3.5 w-3.5" aria-hidden="true" />Show</> : <><EyeOff className="h-3.5 w-3.5" aria-hidden="true" />Hide</>}</Button>
            )}
            {canModerate && c.kind === "comment" && <Button size="sm" variant="ghost" className="ml-auto text-rose-700 hover:bg-rose-50 hover:text-rose-800" disabled={busy !== null} onClick={() => setConfirmDelete(true)}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />Delete</Button>}
          </div>

          {selected && (
            <details className="group mt-3 lg:hidden">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-[12.5px] font-semibold text-indigo-700">
                <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />Post &amp; commenter details
              </summary>
              <div className="mt-3 space-y-3"><RightRail c={c} canReply={canReply} onChanged={onChanged} /></div>
            </details>
          )}
          {composer && canReply && (
            <div>
              <Composer c={c} mode={composer} saved={saved} onMode={(m) => onComposer(m)} onSavedAdd={onSavedAdd} onClose={() => onComposer(null)} onSent={(markDone) => {
                if (markDone) {
                  onDone(c.id)
                } else {
                  onComposer(null)
                  onChanged()
                }
              }} />
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog open={confirmCommentsOff} title="Turn off comments on this post?"
        description="Nobody can add new comments to this Instagram post until you turn them on again in Instagram." confirmLabel="Turn off"
        onCancel={() => setConfirmCommentsOff(false)}
        onConfirm={() => { setConfirmCommentsOff(false); void act("comments-off", `/api/social/comments/${c.id}/post-comments`, json({ enabled: false }), "Comments turned off on this post.") }} />
      <ConfirmDialog open={confirmDelete} title="Delete this comment?" description={`It is removed from ${CHANNEL_LABEL[c.channel]} for everyone. This cannot be undone.`}
        confirmLabel="Delete" variant="destructive" onCancel={() => setConfirmDelete(false)}
        onConfirm={() => { setConfirmDelete(false); void act("delete", `/api/social/comments/${c.id}`, { method: "DELETE" }, "Comment deleted.", { thenDone: true }) }} />
    </article>
  )
}

/** One concierge draft (POST …/suggest { mode: "both" }). */
interface AiDraft { text: string; sources: Array<{ title: string; kind: string; id?: string }>; blocked: string[]; confidence: number }

function parseDraft(v: unknown): AiDraft | null {
  if (!v || typeof v !== "object") return null
  const o = v as Record<string, unknown>
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [])
  return {
    text: typeof o.text === "string" ? o.text : "",
    sources: Array.isArray(o.sources)
      ? o.sources.filter((s): s is { title: string; kind: string; id?: string } => Boolean(s && typeof s === "object" && typeof (s as { title?: unknown }).title === "string")).slice(0, 8)
      : [],
    blocked: strings(o.blocked).slice(0, 10),
    confidence: typeof o.confidence === "number" ? o.confidence : 0,
  }
}

function DraftCard({ label, draft, unavailable, disabled, onUse }: {
  label: string; draft: AiDraft | null; unavailable?: string; disabled: boolean; onUse: (text: string) => void
}) {
  return (
    <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] font-semibold text-slate-700">{label}</p>
        {draft && draft.text && <span className="text-[11px] tabular-nums text-slate-500">Match {Math.round(draft.confidence * 100)}%</span>}
      </div>
      {!draft ? (
        <p className="mt-1.5 text-[12.5px] text-slate-500">{unavailable ?? "No draft."}</p>
      ) : (
        <>
          {draft.text
            ? <p className="mt-1.5 whitespace-pre-wrap break-words text-[13.5px] text-slate-800">{draft.text}</p>
            : <p className="mt-1.5 text-[12.5px] text-slate-500">No safe draft — answer this one yourself.</p>}
          {draft.sources.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Sources">
              {draft.sources.map((src, i) => (
                <li key={`${src.id ?? src.title}-${i}`} className="max-w-full truncate rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700" title={src.title}>
                  <FileText className="mr-1 inline h-3 w-3" aria-hidden="true" />From: {src.title}
                </li>
              ))}
            </ul>
          )}
          {draft.blocked.length > 0 && (
            <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-900" role="note">
              <ul className="space-y-0.5">{draft.blocked.map((b, i) => <li key={i} className="break-words">{b}</li>)}</ul>
            </div>
          )}
          {draft.text && (
            <Button size="sm" variant="outline" className="mt-2" disabled={disabled} onClick={() => onUse(draft.text)}>
              <Check className="h-3.5 w-3.5" aria-hidden="true" />Use this
            </Button>
          )}
        </>
      )}
    </div>
  )
}

function Composer({ c, mode, saved, onMode, onSavedAdd, onClose, onSent }: {
  c: CommentItem; mode: "reply" | "private"; saved: SavedReply[]
  onMode: (m: "reply" | "private") => void; onSavedAdd: (r: SavedReply) => void; onClose: () => void; onSent: (markDone: boolean) => void
}) {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [markDone, setMarkDone] = useState(true)
  const [lockedBy, setLockedBy] = useState<string | null>(c.replying_name)
  const boxRef = useRef<HTMLTextAreaElement>(null)
  const claimed = useRef(false)
  const [drafts, setDrafts] = useState<{ public: AiDraft | null; private: AiDraft | null } | null>(null)
  const max = mode === "private" ? (c.channel === "instagram" ? 1000 : 2000) : 2200

  useEffect(() => { boxRef.current?.focus() }, [mode])
  useEffect(() => { try { setMarkDone(localStorage.getItem(MARK_DONE_KEY) !== "0") } catch { /* private window */ } }, [])

  // The "someone is replying" lock while typing; released on close.
  const claim = useCallback(async () => {
    try {
      const res = await fetch(`/api/social/comments/${c.id}`, json({ claim: "claim" }, "PATCH"))
      if (res.status === 409) { const b = await res.json().catch(() => ({})); setLockedBy(b.holder_name ?? "A teammate"); claimed.current = false; return }
      if (res.ok) { claimed.current = true; setLockedBy(null) }
    } catch { /* the server still refuses a send while someone else holds the lock */ }
  }, [c.id])
  useEffect(() => {
    if (!text.trim()) return
    if (!claimed.current) void claim()
    const t = setInterval(() => { if (claimed.current) void claim() }, 30_000)
    return () => clearInterval(t)
  }, [text, claim])
  useEffect(() => () => {
    if (claimed.current) void fetch(`/api/social/comments/${c.id}`, { ...json({ claim: "release" }, "PATCH"), keepalive: true }).catch(() => {})
  }, [c.id])

  async function send() {
    if (!text.trim() || busy) return
    setBusy("send")
    try {
      await apiFetch(`/api/social/comments/${c.id}/${mode === "private" ? "private-reply" : "reply"}`, json({ text }))
      toast.success(mode === "private" ? "Private message sent." : "Reply posted.")
      claimed.current = false
      setText("")
      onSent(markDone)
    } catch (err) {
      console.error("[comments] send failed:", err)
      toast.error(errorText(err, "Could not send. Try again."))
    } finally {
      setBusy(null)
    }
  }

  async function suggest() {
    if (busy) return
    setBusy("suggest")
    try {
      const res = await apiFetch(`/api/social/comments/${c.id}/suggest`, json({ mode: mode === "private" ? "private" : "public" }))
      const body = (await res.json()) as { draft?: unknown; warnings?: unknown }
      if (typeof body.draft === "string") setText(body.draft.slice(0, max))
      const warnings = Array.isArray(body.warnings) ? body.warnings.filter((w): w is string => typeof w === "string") : []
      if (warnings.length) toast.warning(warnings.join(" "))
    } catch (err) {
      console.error("[comments] suggest failed:", err)
      toast.error(errorText(err, "Could not suggest a reply."))
    } finally {
      setBusy(null)
    }
  }

  async function draftBoth() {
    if (busy) return
    setBusy("both")
    try {
      const res = await apiFetch(`/api/social/comments/${c.id}/suggest`, json({ mode: "both" }))
      const body = (await res.json()) as { public?: unknown; private?: unknown }
      setDrafts({ public: parseDraft(body.public), private: parseDraft(body.private) })
    } catch (err) {
      console.error("[comments] draft both failed:", err)
      toast.error(errorText(err, "Could not draft replies."))
    } finally {
      setBusy(null)
    }
  }

  function applyDraft(target: "reply" | "private", draftText: string) {
    const limit = target === "private" ? (c.channel === "instagram" ? 1000 : 2000) : 2200
    if (target !== mode) onMode(target)
    setText([...draftText].slice(0, limit).join(""))
    boxRef.current?.focus()
  }

  async function saveAsReply() {
    const t = text.trim()
    if (!t || busy) return
    setBusy("save")
    try {
      const res = await apiFetch("/api/social/comments/saved-replies", json({ title: t.split(/\s+/).slice(0, 3).join(" ").slice(0, 40), body: t }))
      const body = (await res.json()) as { reply?: SavedReply }
      if (body.reply) onSavedAdd(body.reply)
      toast.success("Saved for next time.")
    } catch (err) {
      console.error("[comments] save reply failed:", err)
      toast.error(errorText(err, "Could not save the reply."))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="mt-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-3">
      {lockedBy && <p className="mb-2 rounded-lg bg-indigo-50 px-3 py-1.5 text-[12px] text-indigo-800" role="status">{lockedBy} is replying to this comment.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Reply type" className="flex rounded-lg bg-white p-0.5 ring-1 ring-slate-200">
          <button type="button" role="tab" aria-selected={mode === "reply"} onClick={() => onMode("reply")} className={cn("rounded-md px-2.5 py-1 text-[12px] font-semibold", mode === "reply" ? "bg-slate-800 text-white" : "text-slate-500")}>Public reply</button>
          <button type="button" role="tab" aria-selected={mode === "private"} disabled={!c.can_private_reply} onClick={() => onMode("private")}
            className={cn("rounded-md px-2.5 py-1 text-[12px] font-semibold disabled:opacity-50", mode === "private" ? "bg-slate-800 text-white" : "text-slate-500")}
            title={c.can_private_reply ? undefined : c.private_replied ? "Already sent" : "Only within 7 days of the comment"}>Private message</button>
        </div>
        <span className="text-[11px] text-slate-500">{mode === "private" ? "One private message, within 7 days; their answer continues in the Inbox." : `Shows under the ${c.kind === "mention" ? "mention" : "post"}.`}</span>
      </div>
      {saved.length > 0 && (
        <div className="scroll-styled mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
          {saved.map((r) => (
            <button key={r.id} type="button" onClick={() => setText(r.body.slice(0, max))} title={r.body}
              className="shrink-0 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50">
              {r.personal && <Bookmark className="mr-1 inline h-3 w-3" aria-hidden="true" />}{r.title}
            </button>
          ))}
        </div>
      )}
      <label htmlFor={`reply-${c.id}`} className="sr-only">{mode === "private" ? "Private message" : "Public reply"}</label>
      <textarea id={`reply-${c.id}`} ref={boxRef} value={text} onChange={(e) => setText(e.target.value)} maxLength={max} rows={3} autoComplete="off"
        onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } if (e.key === "Escape") onClose() }}
        placeholder={mode === "private" ? "A private message to this person…" : "Your public reply…"}
        className="mt-2 w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 text-[14px] text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300" />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void suggest()}>
          {busy === "suggest" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}Suggest
        </Button>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void draftBoth()} title="Drafts the public reply and the private message from your knowledge">
          {busy === "both" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <MessagesSquare className="h-3.5 w-3.5" aria-hidden="true" />}Draft both
        </Button>
        {text.trim() && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void saveAsReply()}><Plus className="h-3.5 w-3.5" aria-hidden="true" />Save reply</Button>}
        <span className="text-[11px] tabular-nums text-slate-400">{max - text.length}</span>
        <label className="ml-auto flex items-center gap-1.5 text-[12px] text-slate-600">
          <input type="checkbox" checked={markDone} onChange={(e) => { setMarkDone(e.target.checked); try { localStorage.setItem(MARK_DONE_KEY, e.target.checked ? "1" : "0") } catch { /* private window */ } }} />
          Mark done
        </label>
        <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button size="sm" disabled={!text.trim() || busy !== null || Boolean(lockedBy)} onClick={() => void send()}>
          {busy === "send" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Send className="h-3.5 w-3.5" aria-hidden="true" />}
          {mode === "private" ? "Send privately" : "Post reply"}
        </Button>
      </div>
      {drafts && (
        <section className="mt-3" aria-label="AI drafts" aria-live="polite">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[12px] text-slate-600">Drafted from your knowledge. Prices, dates and times not found there are removed.</p>
            <Button size="sm" variant="ghost" onClick={() => setDrafts(null)} aria-label="Close drafts"><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <DraftCard label="Public reply" draft={drafts.public} disabled={busy !== null} onUse={(t) => applyDraft("reply", t)} />
            <DraftCard label="Private message" draft={drafts.private} disabled={busy !== null || !c.can_private_reply}
              unavailable={c.kind === "mention" ? "A mention has no private message." : undefined} onUse={(t) => applyDraft("private", t)} />
          </div>
          {drafts.private?.text && !c.can_private_reply && (
            <p className="mt-1.5 text-[11.5px] text-slate-500">{c.private_replied ? "A private message was already sent." : "Private messages are only possible within 7 days of the comment."}</p>
          )}
        </section>
      )}
    </div>
  )
}

function RightRail({ c, canReply, onChanged }: { c: CommentItem; canReply: boolean; onChanged: () => void }) {
  const [post, setPost] = useState<PostStats | null>(null)
  const [postFailed, setPostFailed] = useState(false)
  const [who, setWho] = useState<Commenter | null>(null)

  useEffect(() => {
    let cancelled = false
    if (c.post_id) {
      apiFetch(`/api/social/comments/${c.id}/post`).then((r) => r.json()).then((d: PostStats) => { if (!cancelled) setPost(d) })
        .catch((e) => { console.warn("[comments] post:", e); if (!cancelled) setPostFailed(true) })
    }
    apiFetch(`/api/social/comments/${c.id}/commenter`).then((r) => r.json()).then((d: Commenter) => { if (!cancelled) setWho(d) })
      .catch((e) => console.warn("[comments] commenter:", e))
    return () => { cancelled = true }
  }, [c.id, c.post_id])

  async function correct(field: "sentiment" | "intent", value: string) {
    try {
      await apiFetch(`/api/social/comments/${c.id}`, json({ [field]: value }, "PATCH"))
      toast.success("Thanks — reading corrected.")
      onChanged()
    } catch (err) {
      console.error("[comments] correction failed:", err)
      toast.error(errorText(err, "Could not save the correction."))
    }
  }

  const picture = post?.picture ?? c.post_media_url
  const caption = post?.caption ?? c.post_caption
  const link = post?.permalink ?? c.post_link
  const p = who?.profile ?? null
  const displayName = p?.name || name(c)
  const handle = p?.username || c.from_username

  return (
    <>
      {/* Post */}
      {(c.post_id || caption || picture) && (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="relative aspect-[16/9] bg-slate-100">
            {picture ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={picture} alt="" width={360} height={203} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-slate-400" aria-hidden="true"><ImageIcon className="h-8 w-8" /></span>
            )}
            <span className="absolute left-3 top-3 inline-flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-0.5 text-[10.5px] font-bold uppercase tracking-wider text-white backdrop-blur-sm">
              <FileText className="h-3 w-3" aria-hidden="true" />Post · {CHANNEL_LABEL[c.channel]}{c.is_ad ? " · Ad" : ""}
            </span>
            {post?.posted_at && (
              <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-3 pb-2 pt-6 text-[12px] font-semibold text-white">Published {shortDate(post.posted_at)}</span>
            )}
          </div>
          <div className="p-4">
            <p className="flex items-center gap-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500"><ArrowUpRight className="h-3 w-3" aria-hidden="true" />Post context</p>
            <p lang={isMalayalam(caption) ? "ml" : undefined} className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words text-[13px] text-slate-700">{caption ?? "(no caption)"}</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[12.5px] font-semibold tabular-nums">
              <span className="inline-flex items-center gap-1 text-rose-600" title="Likes"><Heart className="h-3.5 w-3.5" aria-hidden="true" />{compact(post?.likes ?? c.post_likes)}</span>
              <span className="inline-flex items-center gap-1 text-sky-600" title="Comments"><MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />{compact(post?.comments ?? c.post_comments)}</span>
              <span className="inline-flex items-center gap-1 text-emerald-600" title="Shares"><Share2 className="h-3.5 w-3.5" aria-hidden="true" />{compact(post?.shares)}</span>
              <span className="inline-flex items-center gap-1 text-slate-500" title="Views"><Views className="h-3.5 w-3.5" aria-hidden="true" />{compact(post?.views)}</span>
              {link && <a href={link} target="_blank" rel="noopener noreferrer nofollow" className="ml-auto inline-flex items-center gap-0.5 text-indigo-700 hover:underline">Open post<ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" /></a>}
            </div>
            {(post?.reach != null || post?.saves != null) && (
              <p className="mt-1.5 text-[11.5px] text-slate-500 tabular-nums">{post?.reach != null ? `Reach ${compact(post.reach)}` : ""}{post?.reach != null && post?.saves != null ? " · " : ""}{post?.saves != null ? `Saved ${compact(post.saves)}` : ""}</p>
            )}
            {postFailed && <p className="mt-1.5 text-[11.5px] text-amber-800">Live numbers could not be read from Meta right now.</p>}
          </div>
        </div>
      )}

      {/* Commenter */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <p className="flex items-center gap-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500"><Users className="h-3 w-3" aria-hidden="true" />Commenter</p>
        <div className="mt-3 flex items-center gap-3">
          {p?.picture ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={p.picture} alt="" width={56} height={56} referrerPolicy="no-referrer" className="h-14 w-14 shrink-0 rounded-2xl object-cover ring-1 ring-slate-200" />
          ) : (
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-500 to-indigo-600 text-[16px] font-bold text-white" aria-hidden="true">{initials(displayName)}</span>
          )}
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1 truncate text-[15px] font-bold text-slate-900"><span className="truncate">{displayName}</span>{p?.verified && <BadgeCheck className="h-4 w-4 shrink-0 text-sky-600" aria-label="Verified" />}</p>
            {handle && <p className="truncate text-[12.5px] text-slate-500">@{handle}</p>}
            {(p?.follows_you || p?.you_follow) && (
              <p className="mt-1 flex flex-wrap gap-1">
                {p?.follows_you && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">Follows you</span>}
                {p?.you_follow && <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">You follow</span>}
              </p>
            )}
          </div>
          {(who?.contact_id || c.contact_id) && (
            <Link href={`/contacts?open=${encodeURIComponent((who?.contact_id || c.contact_id)!)}`} aria-label="Open contact" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50"><UserPlus className="h-4 w-4" aria-hidden="true" /></Link>
          )}
        </div>
        <dl className="mt-4 grid grid-cols-3 divide-x divide-slate-100 rounded-xl border border-slate-200 text-center">
          <div className="px-1 py-2.5"><Users className="mx-auto h-3.5 w-3.5 text-slate-400" aria-hidden="true" /><dd className="mt-1 text-[14px] font-bold tabular-nums text-slate-900">{compact(p?.followers)}</dd><dt className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500">Followers</dt></div>
          <div className="px-1 py-2.5"><CalendarDays className="mx-auto h-3.5 w-3.5 text-slate-400" aria-hidden="true" /><dd className="mt-1 text-[14px] font-bold text-slate-900">{who?.first_comment_at ? new Date(who.first_comment_at).toLocaleDateString("en-IN", { month: "short", year: "numeric" }) : "—"}</dd><dt className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500">Since</dt></div>
          <div className="px-1 py-2.5"><History className="mx-auto h-3.5 w-3.5 text-slate-400" aria-hidden="true" /><dd className="mt-1 text-[14px] font-bold tabular-nums text-slate-900">{who ? who.comments_on_our_posts : "—"}</dd><dt className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500">Interactions</dt></div>
        </dl>
        {who?.bio && <p className="mt-3 line-clamp-4 whitespace-pre-wrap break-words text-[12px] text-slate-600">{who.bio}</p>}
        {who?.posts != null && <p className="mt-1 text-[11.5px] text-slate-500">{who.posts.toLocaleString("en-IN")} posts on Instagram</p>}
        <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
          {who?.source === "messaged" ? "Profile from Meta — they have messaged you."
            : who?.source === "business_account" ? "Public profile of an Instagram business or creator account."
            : c.channel === "instagram" ? "Instagram shares a personal account's picture and followers only after they message you; until then only the @username. Location is never shared."
            : "Facebook shares only the name of someone who commented, until they message your Page."}
        </p>
      </div>

      {/* AI read */}
      {c.sentiment && (
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <p className="flex items-center gap-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-500"><Sparkles className="h-3 w-3" aria-hidden="true" />AI sentiment read</p>
          <div className="mt-2 flex items-baseline justify-between">
            <p className="text-[15px] font-bold uppercase tracking-wider text-slate-900">{c.sentiment}{c.intent ? ` · ${c.intent}` : ""}</p>
            {c.ai_confidence != null && <p className="font-mono text-[11.5px] text-slate-500">{Math.round(c.ai_confidence * 100)}% confidence</p>}
          </div>
          {c.ai_confidence != null && (
            <div className="mt-2 h-2 rounded-full bg-slate-100" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(c.ai_confidence * 100)} aria-label="Confidence">
              <div className="h-full rounded-full bg-gradient-to-r from-slate-400 to-slate-600" style={{ width: `${Math.round(c.ai_confidence * 100)}%` }} />
            </div>
          )}
          {c.ai_reason && <p className="mt-2 text-[12.5px] leading-relaxed text-slate-600">{c.ai_reason}</p>}
          {canReply && (
            <label className="mt-3 block text-[11.5px] text-slate-500">Wrong? Change
              <select className="mt-1 h-8 w-full rounded-lg border border-slate-200 px-2 text-[12px] text-slate-700" defaultValue=""
                onChange={(e) => { const [k, v] = e.target.value.split(":"); if ((k === "sentiment" || k === "intent") && v) void correct(k, v) }}>
                <option value="">Choose the right reading…</option>
                <optgroup label="Feeling">{["positive", "neutral", "negative"].map((x) => <option key={x} value={`sentiment:${x}`}>{x}</option>)}</optgroup>
                <optgroup label="About">{["question", "price", "registration", "complaint", "praise", "spam", "abuse", "other"].map((x) => <option key={x} value={`intent:${x}`}>{x}</option>)}</optgroup>
              </select>
            </label>
          )}
        </div>
      )}
    </>
  )
}

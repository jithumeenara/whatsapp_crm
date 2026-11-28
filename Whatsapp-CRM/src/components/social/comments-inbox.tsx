"use client"

/**
 * Comments — Instagram and Facebook comments as a calm two-pane triage
 * queue (docs/plans/comments-inbox-plan.md): list on the left, the comment
 * with its post and a composer in the middle, who wrote it and the AI read
 * on the right (xl). Keyboard: j/k move, r reply, p private, e done, h hide,
 * l lead, x select, / search, ? help, Esc leave the box (can be turned off).
 * On a phone: list, then a full-screen comment (?c=<id>, Back works).
 *
 * Only what Meta really gives is shown: a commenter's @username (and a name
 * on Facebook) — never followers or location for someone who only commented.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import {
  EyeOff, Eye, Trash2, Send, MessageCircle, Check, RotateCcw, ExternalLink, Loader2, MessagesSquare, Sparkles, AtSign,
  UserPlus, MessageSquareOff, Search, ChevronLeft, Languages, Keyboard, Heart, Megaphone, HelpCircle, Bookmark, X, Plus, Settings2, Undo2,
} from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { everyWhileVisible } from "@/lib/visible-interval"
import { useAuth } from "@/hooks/use-auth"
import { hasMinRole, isAccountRole } from "@/lib/auth/roles"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { EmptyState } from "@/components/ui/empty-state"
import { CommentsSettings } from "./comments-settings"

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
}
interface SavedReply { id: string; title: string; body: string; personal: boolean }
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
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h`
}

function fullWhen(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

/** Waiting colour against the reply target: slate, amber past half, rose past it. */
function waitTone(c: CommentItem, slaMin: number, now: number): string {
  if (c.status !== "open" || c.first_response_at) return "text-slate-400"
  const m = (now - new Date(c.commented_at).getTime()) / 60000
  if (m >= slaMin) return "text-rose-700 font-semibold"
  if (m >= slaMin / 2) return "text-amber-800 font-semibold"
  return "text-slate-500"
}

const isQuestion = (c: CommentItem) => c.intent === "question" || (c.text ?? "").includes("?")
const name = (c: CommentItem) => c.from_name || (c.from_username ? `@${c.from_username}` : "Someone")
const initial = (c: CommentItem) => (name(c).replace(/^@/, "")[0] ?? "?").toUpperCase()
const isMalayalam = (t: string | null) => /[ഀ-ൿ]/.test(t ?? "")

function Sparkline({ points, label }: { points: number[]; label: string }) {
  const max = Math.max(1, ...points)
  const d = points.map((p, i) => `${(i / Math.max(1, points.length - 1)) * 60},${18 - (p / max) * 16}`).join(" ")
  return (
    <svg viewBox="0 0 60 20" className="h-5 w-16 text-indigo-500" role="img" aria-label={label}>
      <polyline points={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

export function CommentsInbox() {
  const { accountRole } = useAuth()
  const canModerate = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "supervisor"))
  const canReply = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "agent"))
  const canAdmin = Boolean(accountRole && isAccountRole(accountRole) && hasMinRole(accountRole, "admin"))
  const [settingsOpen, setSettingsOpen] = useState(false)
  // The role is known only in the browser: show role-only controls after mount (no hydration mismatch).
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()

  const [tab, setTab] = useState<Tab>("open")
  const [channel, setChannel] = useState<Channel>("")
  const [chip, setChip] = useState<Chip>("")
  const [oldest, setOldest] = useState(false)
  const [search, setSearch] = useState("")
  const [debounced, setDebounced] = useState("")
  const [items, setItems] = useState<CommentItem[]>([])
  const [counts, setCounts] = useState<Counts | null>(null)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(params.get("c"))
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [stats, setStats] = useState<Stats | null>(null)
  const [settings, setSettings] = useState<Settings>({ sla_minutes: 120, ai_read: false, shortcuts: true })
  const [helpOpen, setHelpOpen] = useState(false)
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

  const loadRef = useRef(load)
  useEffect(() => { loadRef.current = load }, [load])
  useEffect(() => { void loadRef.current() }, [tab, channel, chip, oldest, debounced])

  const loadStats = useCallback(async () => {
    try { setStats((await (await apiFetch("/api/social/comments/stats")).json()) as Stats) } catch (err) { console.warn("[comments] stats:", err) }
  }, [])
  useEffect(() => {
    void loadStats()
    apiFetch("/api/social/comments/settings").then((r) => r.json()).then((s: Settings) => setSettings(s)).catch((e) => console.warn("[comments] settings:", e))
  }, [loadStats])
  useEffect(() => everyWhileVisible(() => { void loadRef.current({ quiet: true }); void loadStats() }, 20_000), [loadStats])

  const refresh = useCallback(() => { void loadRef.current({ quiet: true }); void loadStats() }, [loadStats])

  // Keep a valid selection: the one in the URL, else the first in the list (desktop only).
  const selected = useMemo(() => items.find((c) => c.id === selectedId) ?? null, [items, selectedId])
  const index = selected ? items.findIndex((c) => c.id === selected.id) : -1

  const select = useCallback((id: string | null, opts: { push?: boolean } = {}) => {
    setSelectedId(id)
    const q = new URLSearchParams(params.toString())
    if (id) q.set("c", id); else q.delete("c")
    const url = `${pathname}${q.toString() ? `?${q}` : ""}`
    if (opts.push) router.push(url, { scroll: false }); else router.replace(url, { scroll: false })
  }, [params, router, pathname])

  useEffect(() => {
    if (!loading && !selected && items.length > 0 && typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches) {
      setSelectedId(items[0].id)
    }
  }, [loading, selected, items])

  const move = useCallback((step: number) => {
    if (items.length === 0) return
    const i = index < 0 ? 0 : Math.min(items.length - 1, Math.max(0, index + step))
    select(items[i].id)
    document.getElementById(`crow-${items[i].id}`)?.scrollIntoView({ block: "nearest" })
  }, [items, index, select])

  // After "done", the next comment comes up.
  const afterDone = useCallback((id: string) => {
    const i = items.findIndex((c) => c.id === id)
    const next = items[i + 1] ?? items[i - 1] ?? null
    if (tab === "open") setItems((prev) => prev.filter((c) => c.id !== id))
    select(next?.id ?? null)
    refresh()
  }, [items, tab, select, refresh])

  const composerRef = useRef<{ open: (mode: "reply" | "private") => void; act: (key: string) => void } | null>(null)

  // Keyboard shortcuts (never inside a text box; can be turned off in settings).
  useEffect(() => {
    if (!settings.shortcuts) return
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null
      const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key
      if (k === "j") { e.preventDefault(); move(1) }
      else if (k === "k") { e.preventDefault(); move(-1) }
      else if (k === "/") { e.preventDefault(); searchRef.current?.focus() }
      else if (k === "?") { e.preventDefault(); setHelpOpen((v) => !v) }
      else if (k === "x" && selected) { e.preventDefault(); setChecked((prev) => { const n = new Set(prev); if (n.has(selected.id)) n.delete(selected.id); else n.add(selected.id); return n }) }
      else if (selected && canReply && (k === "r" || k === "p")) { e.preventDefault(); composerRef.current?.open(k === "r" ? "reply" : "private") }
      else if (selected && canReply && k === "e") { e.preventDefault(); composerRef.current?.act("status") }
      else if (selected && canModerate && k === "h") { e.preventDefault(); composerRef.current?.act("hide") }
      else if (selected && canReply && k === "l") { e.preventDefault(); composerRef.current?.act("lead") }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [settings.shortcuts, move, selected, canReply, canModerate])

  async function bulk(action: "done" | "open" | "assign" | "label", extra: Record<string, unknown> = {}) {
    const ids = [...checked]
    if (ids.length === 0) return
    try {
      await apiFetch("/api/social/comments/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, action, ...extra }) })
      toast.success(`${ids.length} comment${ids.length === 1 ? "" : "s"} updated.`)
      setChecked(new Set())
      refresh()
    } catch (err) {
      console.error("[comments] bulk failed:", err)
      toast.error(errorText(err, "Could not update those comments."))
    }
  }

  const live = counts !== null
  const tabs: Array<{ key: Tab; label: string; n: number | undefined }> = [
    { key: "open", label: "To answer", n: counts?.open },
    { key: "done", label: "Done", n: counts?.done },
    { key: "hidden", label: "Hidden", n: counts?.hidden },
    { key: "all", label: "All", n: counts?.all },
  ]
  const chips: Array<{ key: Chip; label: string }> = [
    { key: "questions", label: "Questions" }, { key: "ads", label: "Ads" }, { key: "mine", label: "Mine" }, { key: "unassigned", label: "Unassigned" },
  ]
  const series = stats?.daily.map((d) => d.comments) ?? []

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className={cn("flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-6", selected ? "hidden lg:flex" : "flex")}>
        <h1 className="text-[20px] font-semibold text-slate-900">Comments</h1>
        {live && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />Live · Instagram &amp; Facebook
          </span>
        )}
        <div className="relative ml-auto w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <label htmlFor="comments-search" className="sr-only">Search comments</label>
          <input id="comments-search" ref={searchRef} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search people, words, posts"
            className="h-9 w-full rounded-lg border border-slate-200 bg-white pl-8 pr-10 text-[13px]" autoComplete="off" />
          <kbd className="absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-slate-200 px-1 text-[10px] text-slate-400 sm:block">/</kbd>
        </div>
        <Button variant="ghost" size="sm" onClick={() => setHelpOpen(true)} aria-label="Keyboard shortcuts" className="hidden lg:inline-flex">
          <Keyboard className="h-4 w-4" aria-hidden="true" />
        </Button>
        {mounted && canAdmin && (
          <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}>
            <Settings2 className="h-4 w-4" aria-hidden="true" /><span className="hidden sm:inline">Rules &amp; settings</span>
          </Button>
        )}
      </div>

      {/* KPI strip */}
      {stats && (
        <div className={cn("scroll-styled flex gap-2 overflow-x-auto border-b border-slate-200 bg-white px-4 py-2.5 sm:px-6", selected && "hidden lg:flex")}>
          {[
            { label: "Awaiting reply", value: String(stats.awaiting), hint: stats.oldest_waiting_at ? `oldest ${ago(stats.oldest_waiting_at, now)}` : "none waiting" },
            { label: "Median first reply", value: stats.median_first_min == null ? "—" : stats.median_first_min < 60 ? `${stats.median_first_min}m` : `${Math.round(stats.median_first_min / 60)}h`, hint: "last 7 days" },
            { label: "Open questions", value: stats.questions == null ? "—" : String(stats.questions), hint: "to answer" },
            { label: "Hidden this week", value: stats.hidden_rules == null ? "—" : String((stats.hidden_rules ?? 0) + (stats.hidden_team ?? 0)), hint: stats.hidden_rules == null ? "" : `rules ${stats.hidden_rules} · team ${stats.hidden_team}` },
            ...(settings.ai_read && stats.negative != null ? [{ label: "Negative this week", value: String(stats.negative), hint: "AI read" }] : []),
          ].map((k) => (
            <div key={k.label} className="flex min-w-[150px] shrink-0 items-end justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
              <div className="min-w-0">
                <p className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">{k.label}</p>
                <p className="text-[18px] font-semibold text-slate-900 tabular-nums">{k.value}</p>
                <p className="truncate text-[11px] text-slate-400">{k.hint}</p>
              </div>
              {k.label === "Awaiting reply" && series.length > 0 && <Sparkline points={series} label={`New comments per day, last 7 days: ${series.join(", ")}`} />}
            </div>
          ))}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[380px_minmax(0,1fr)] xl:grid-cols-[380px_minmax(0,1fr)_300px]">
        {/* Left: list */}
        <section aria-label="Comments" className={cn("flex min-h-0 flex-col border-r border-slate-200 bg-white", selected && "hidden lg:flex")}>
          <div className="space-y-2 border-b border-slate-100 p-3">
            <div role="tablist" aria-label="Show" className="scroll-styled flex gap-1 overflow-x-auto rounded-lg bg-slate-100 p-0.5">
              {tabs.map((t) => (
                <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => { setTab(t.key); setChecked(new Set()) }}
                  className={cn("flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-[12.5px] font-semibold", tab === t.key ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-700")}>
                  {t.label}{t.n !== undefined && <span className="tabular-nums text-slate-400">{t.n}</span>}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["", "instagram", "facebook"] as Channel[]).map((ch) => (
                <button key={ch || "all"} type="button" aria-pressed={channel === ch} onClick={() => setChannel(ch)}
                  className={cn("rounded-full border px-2.5 py-1 text-[11.5px] font-semibold", channel === ch ? "border-slate-800 bg-slate-800 text-white" : "border-slate-200 text-slate-600 hover:bg-slate-50")}>
                  {ch === "" ? "All channels" : `${CHANNEL_LABEL[ch]}${counts ? ` ${counts[ch]}` : ""}`}
                </button>
              ))}
              {chips.map((c) => (
                <button key={c.key} type="button" aria-pressed={chip === c.key} onClick={() => setChip(chip === c.key ? "" : c.key)}
                  className={cn("rounded-full border px-2.5 py-1 text-[11.5px] font-semibold", chip === c.key ? "border-indigo-500 bg-indigo-50 text-indigo-700" : "border-slate-200 text-slate-600 hover:bg-slate-50")}>
                  {c.label}
                </button>
              ))}
              <button type="button" onClick={() => setOldest((v) => !v)} aria-pressed={oldest}
                className="ml-auto rounded-full border border-slate-200 px-2.5 py-1 text-[11.5px] font-semibold text-slate-600 hover:bg-slate-50">
                {oldest ? "Oldest waiting" : "Newest"}
              </button>
            </div>
          </div>

          {checked.size > 0 && canReply && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-indigo-100 bg-indigo-50 px-3 py-2" role="region" aria-label="Selected comments">
              <span className="text-[12px] font-semibold text-indigo-800">{checked.size} selected</span>
              <Button size="sm" variant="outline" onClick={() => void bulk("done")}>Done</Button>
              <Button size="sm" variant="outline" onClick={() => void bulk("open")}>To answer</Button>
              {canModerate && <Button size="sm" variant="ghost" onClick={() => void bulk("assign", { user_id: null })}>Unassign</Button>}
              <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())} aria-label="Clear selection"><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>
            </div>
          )}

          <div className="scroll-styled min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <ul className="space-y-px p-2" aria-label="Loading">
                {Array.from({ length: 6 }).map((_, i) => <li key={i} className="h-[72px] animate-pulse rounded-lg bg-slate-50 motion-reduce:animate-none" />)}
              </ul>
            ) : failed ? (
              <div className="px-6 py-10 text-center text-[13px] text-slate-500">
                Couldn&apos;t load comments. <button type="button" className="font-semibold text-slate-900 underline" onClick={() => void load()}>Try again</button>
              </div>
            ) : items.length === 0 ? (
              <EmptyState
                icon={<MessagesSquare className="h-6 w-6" aria-hidden />}
                title={tab === "open" && !debounced && !chip ? "All caught up" : "No comments here"}
                description={tab === "open" && !debounced && !chip ? "New comments on your Instagram account and Facebook Page appear here." : "Try another tab, chip or search."}
              />
            ) : (
              <ul className="space-y-px p-2">
                {items.map((c) => {
                  const active = c.id === selected?.id
                  return (
                    <li key={c.id} id={`crow-${c.id}`} className="group relative">
                      <button type="button" onClick={() => select(c.id, { push: true })} aria-current={active ? "true" : undefined}
                        className={cn("flex w-full items-start gap-2.5 rounded-lg border-l-2 px-2.5 py-2.5 text-left", active ? "border-indigo-500 bg-indigo-50/60" : "border-transparent hover:bg-slate-50", c.status === "open" && !active && "border-l-rose-300")}>
                        <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[13px] font-bold text-white", c.channel === "instagram" ? "bg-gradient-to-br from-fuchsia-500 to-orange-400" : "bg-blue-600")} aria-hidden="true">{initial(c)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-slate-800">{name(c)}</span>
                            {isMalayalam(c.text) && <span className="rounded bg-slate-100 px-1 text-[10px] font-semibold text-slate-600">ML</span>}
                            {c.is_ad && <span className="rounded bg-amber-50 px-1 text-[10px] font-semibold text-amber-800">Ad</span>}
                            <span className={cn("ml-auto shrink-0 text-[11px] tabular-nums", waitTone(c, settings.sla_minutes, now))}>{ago(c.commented_at, now)}</span>
                          </span>
                          <span className="mt-0.5 line-clamp-2 break-words text-[12.5px] text-slate-600">{c.text || "(no text)"}</span>
                          <span className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-400">
                            <span className="truncate">{c.kind === "mention" ? "Mentioned you" : `On ${c.post_caption ? c.post_caption.slice(0, 40) : "a post"}`}</span>
                            {isQuestion(c) && <HelpCircle className="h-3 w-3 shrink-0 text-amber-700" aria-label="Question" />}
                            {c.replying_name && <span className="shrink-0 text-indigo-700">· {c.replying_name} replying</span>}
                            {c.assigned_name && <span className="shrink-0">· {c.assigned_name}</span>}
                          </span>
                        </span>
                      </button>
                      {canReply && (
                        <label className={cn("absolute left-1 top-1 rounded bg-white p-0.5", checked.has(c.id) || checked.size > 0 ? "block" : "hidden group-hover:block group-focus-within:block")}>
                          <span className="sr-only">Select comment from {name(c)}</span>
                          <input type="checkbox" checked={checked.has(c.id)} onChange={() => setChecked((prev) => { const n = new Set(prev); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n })} />
                        </label>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
            {!loading && nextOffset !== null && (
              <div className="flex justify-center p-3"><Button variant="outline" size="sm" onClick={() => void load({ more: true })}>Load older</Button></div>
            )}
          </div>
        </section>

        {/* Middle + right */}
        {selected ? (
          <CommentDetail
            key={selected.id}
            c={selected}
            position={`${String(index + 1).padStart(2, "0")} / ${String(items.length).padStart(2, "0")}`}
            now={now}
            slaMin={settings.sla_minutes}
            canReply={canReply}
            canModerate={canModerate}
            onBack={() => select(null)}
            onChanged={refresh}
            onDone={afterDone}
            registerApi={(api) => { composerRef.current = api }}
          />
        ) : (
          <div className="hidden items-center justify-center p-10 text-[13px] text-slate-400 lg:flex xl:col-span-2">Choose a comment to answer.</div>
        )}
      </div>

      {helpOpen && <ShortcutsHelp enabled={settings.shortcuts} onClose={() => setHelpOpen(false)} />}
      {settingsOpen && <CommentsSettings onClose={() => { setSettingsOpen(false); refresh(); apiFetch("/api/social/comments/settings").then((r) => r.json()).then((x: Settings) => setSettings(x)).catch(() => {}) }} />}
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
    <div role="dialog" aria-modal="true" aria-labelledby="kbd-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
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

function CommentDetail({ c, position, now, slaMin, canReply, canModerate, onBack, onChanged, onDone, registerApi }: {
  c: CommentItem; position: string; now: number; slaMin: number; canReply: boolean; canModerate: boolean
  onBack: () => void; onChanged: () => void; onDone: (id: string) => void
  registerApi: (api: { open: (mode: "reply" | "private") => void; act: (key: string) => void }) => void
}) {
  const router = useRouter()
  const [mode, setMode] = useState<"reply" | "private">("reply")
  const [text, setText] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [markDone, setMarkDone] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmCommentsOff, setConfirmCommentsOff] = useState(false)
  const [translation, setTranslation] = useState<string | null>(null)
  const [saved, setSaved] = useState<SavedReply[]>([])
  const [lockedBy, setLockedBy] = useState<string | null>(c.replying_name)
  const boxRef = useRef<HTMLTextAreaElement>(null)
  const claimed = useRef(false)
  const max = mode === "private" ? (c.channel === "instagram" ? 1000 : 2000) : 2200

  useEffect(() => { try { setMarkDone(localStorage.getItem(MARK_DONE_KEY) !== "0") } catch { /* private window */ } }, [])
  useEffect(() => {
    apiFetch("/api/social/comments/saved-replies").then((r) => r.json()).then((d: { replies?: SavedReply[] }) => setSaved(Array.isArray(d.replies) ? d.replies : [])).catch((e) => console.warn("[comments] saved replies:", e))
  }, [])

  // The "someone is replying" lock while this person types; released on leave.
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

  async function act(key: string, url: string, init: RequestInit, done: string, opts: { thenDone?: boolean } = {}) {
    if (busy) return
    setBusy(key)
    try {
      const res = await apiFetch(url, init)
      const body = (await res.json().catch(() => ({}))) as { conversation_id?: string | null }
      toast.success(done, body.conversation_id ? { action: { label: "Open chat", onClick: () => router.push(`/inbox?conversation=${encodeURIComponent(body.conversation_id!)}`) } } : undefined)
      setText("")
      claimed.current = false
      if (opts.thenDone) onDone(c.id); else onChanged()
    } catch (err) {
      console.error(`[comments] ${key} failed:`, err)
      toast.error(errorText(err, "That did not work. Try again."))
    } finally {
      setBusy(null)
    }
  }

  function send() {
    if (!text.trim() || busy) return
    const url = `/api/social/comments/${c.id}/${mode === "private" ? "private-reply" : "reply"}`
    // Both send routes mark the comment done on success.
    void act(mode, url, json({ text }), mode === "private" ? "Private message sent." : "Reply posted.", { thenDone: markDone })
  }

  const actByKey = useCallback((key: string) => {
    if (key === "status") void act("status", `/api/social/comments/${c.id}`, json({ status: c.status === "done" ? "open" : "done" }, "PATCH"), c.status === "done" ? "Moved back to answer." : "Marked done.", { thenDone: c.status !== "done" })
    if (key === "hide" && c.kind === "comment") void act("hide", `/api/social/comments/${c.id}/hide`, json({ hidden: !c.is_hidden }), c.is_hidden ? "Comment shown again." : "Comment hidden.")
    if (key === "lead" && c.contact_id) void act("lead", `/api/social/comments/${c.id}/lead`, { method: "POST" }, "Lead created in the lead pool.")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c])

  useEffect(() => {
    registerApi({
      open: (m) => { if (m === "private" && !c.can_private_reply) { toast.message("A private message is no longer possible for this comment."); return } setMode(m); setTimeout(() => boxRef.current?.focus(), 0) },
      act: actByKey,
    })
  }, [registerApi, actByKey, c.can_private_reply])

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

  async function translate() {
    if (busy || !c.text) return
    setBusy("translate")
    try {
      const target = isMalayalam(c.text) ? "English" : "Malayalam"
      const res = await apiFetch("/api/messages/translate", json({ text: c.text, target_language: target }))
      const body = (await res.json()) as { translated_text?: string }
      setTranslation(typeof body.translated_text === "string" ? body.translated_text : null)
    } catch (err) {
      console.error("[comments] translate failed:", err)
      toast.error(errorText(err, "Could not translate."))
    } finally {
      setBusy(null)
    }
  }

  async function saveAsReply() {
    const t = text.trim()
    if (!t) return
    const title = t.split(/\s+/).slice(0, 3).join(" ").slice(0, 40)
    try {
      const res = await apiFetch("/api/social/comments/saved-replies", json({ title, body: t }))
      const body = (await res.json()) as { reply?: SavedReply }
      if (body.reply) setSaved((prev) => [...prev, body.reply!])
      toast.success("Saved for next time.")
    } catch (err) {
      console.error("[comments] save reply failed:", err)
      toast.error(errorText(err, "Could not save the reply."))
    }
  }

  const waiting = c.status === "open" && !c.first_response_at
  const sentimentTone: Record<string, string> = { positive: "bg-emerald-50 text-emerald-700", negative: "bg-rose-50 text-rose-700", neutral: "bg-slate-100 text-slate-600" }

  return (
    <>
      <section aria-label="Comment" className="flex min-h-0 flex-col bg-background">
        <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2 lg:hidden">
          <Button variant="ghost" size="sm" onClick={onBack}><ChevronLeft className="h-4 w-4" aria-hidden="true" />Comments</Button>
          <span className="ml-auto text-[12px] tabular-nums text-slate-400">{position}</span>
        </div>
        <div className="scroll-styled min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          {/* Post */}
          {(c.post_caption || c.post_link || c.post_media_url) && (
            <div className="flex gap-3 rounded-xl border border-slate-200 bg-white p-3">
              {c.post_media_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={c.post_media_url} alt="" className="h-16 w-16 shrink-0 rounded-lg object-cover sm:h-20 sm:w-20" referrerPolicy="no-referrer" />
              ) : null}
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 text-[11.5px] text-slate-500">
                  <span className={cn("rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold", c.channel === "instagram" ? "bg-pink-50 text-pink-700" : "bg-blue-50 text-blue-700")}>{CHANNEL_LABEL[c.channel]}</span>
                  {c.kind === "mention" ? <span className="inline-flex items-center gap-0.5 text-violet-700"><AtSign className="h-3 w-3" aria-hidden="true" />Their post</span> : "Your post"}
                  {c.is_ad && <span className="inline-flex items-center gap-0.5 text-amber-800"><Megaphone className="h-3 w-3" aria-hidden="true" />Ad</span>}
                </p>
                <p className="mt-1 line-clamp-2 break-words text-[12.5px] text-slate-700">{c.post_caption ?? "(no caption)"}</p>
                <p className="mt-1 flex flex-wrap items-center gap-3 text-[11.5px] text-slate-500">
                  {c.post_likes != null && <span className="inline-flex items-center gap-1 tabular-nums"><Heart className="h-3 w-3" aria-hidden="true" />{c.post_likes.toLocaleString("en-IN")}</span>}
                  {c.post_comments != null && <span className="inline-flex items-center gap-1 tabular-nums"><MessageCircle className="h-3 w-3" aria-hidden="true" />{c.post_comments.toLocaleString("en-IN")}</span>}
                  {c.post_link && <a href={c.post_link} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-0.5 font-medium text-slate-700 underline">Open post <ExternalLink className="h-3 w-3" aria-hidden="true" /></a>}
                </p>
              </div>
            </div>
          )}

          {/* Commenter + comment */}
          <div className="mt-4 flex items-start gap-3">
            <span className={cn("flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[15px] font-bold text-white", c.channel === "instagram" ? "bg-gradient-to-br from-fuchsia-500 to-orange-400" : "bg-blue-600")} aria-hidden="true">{initial(c)}</span>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline gap-x-2 text-[14px] font-semibold text-slate-900">
                {c.contact_id ? <Link href={`/contacts?open=${encodeURIComponent(c.contact_id)}`} className="hover:underline">{name(c)}</Link> : name(c)}
                {c.from_username && c.from_name && <span className="text-[12px] font-normal text-slate-500">@{c.from_username}</span>}
              </p>
              <p className="text-[11.5px] text-slate-500">
                {fullWhen(c.commented_at)}{waiting && <span className={cn("ml-1", waitTone(c, slaMin, now))}>· {ago(c.commented_at, now)} waiting</span>}
              </p>
            </div>
            <span className="hidden text-[12px] tabular-nums text-slate-400 lg:block">{position}</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {c.sentiment && <span className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-semibold", sentimentTone[c.sentiment] ?? sentimentTone.neutral)}>{c.sentiment}</span>}
            {c.intent && <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10.5px] font-semibold text-indigo-700">{c.intent}</span>}
            {c.is_hidden && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10.5px] font-semibold text-amber-800">Hidden{c.hidden_by_rule ? ` by rule “${c.hidden_by_rule}”` : ""}</span>}
            {c.private_replied && <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">Private message sent</span>}
            {c.labels.map((l) => <span key={l} className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">{l}</span>)}
          </div>
          <p lang={isMalayalam(c.text) ? "ml" : undefined} className="mt-3 whitespace-pre-wrap break-words text-[16px] leading-relaxed text-slate-800">{c.text ?? ""}</p>
          {c.text && (
            <div className="mt-1.5">
              <button type="button" onClick={() => void translate()} disabled={busy !== null} className="inline-flex items-center gap-1 text-[12px] font-medium text-slate-600 hover:text-slate-900">
                {busy === "translate" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Languages className="h-3 w-3" aria-hidden="true" />}
                Translate to {isMalayalam(c.text) ? "English" : "Malayalam"}
              </button>
              {translation && <p className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-slate-50 px-3 py-2 text-[13px] text-slate-700">{translation}</p>}
            </div>
          )}

          {c.replies.length > 0 && (
            <ul className="mt-4 space-y-1.5 border-l-2 border-slate-200 pl-3">
              {c.replies.map((r, i) => (
                <li key={i} className="whitespace-pre-wrap break-words text-[13px] text-slate-600"><span className="font-medium text-slate-700">You: </span>{r.text}</li>
              ))}
            </ul>
          )}

          {/* Actions (overflow on small screens is just wrapping) */}
          <div className="mt-4 flex flex-wrap gap-1.5">
            {canReply && (
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => actByKey("status")}>
                {c.status === "done" ? <><RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />To answer</> : <><Check className="h-3.5 w-3.5" aria-hidden="true" />Done</>}
              </Button>
            )}
            {canReply && c.contact_id && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => actByKey("lead")}><UserPlus className="h-3.5 w-3.5" aria-hidden="true" />Make lead</Button>}
            {canModerate && c.kind === "comment" && (
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => actByKey("hide")}>
                {c.is_hidden ? <><Eye className="h-3.5 w-3.5" aria-hidden="true" />Show</> : <><EyeOff className="h-3.5 w-3.5" aria-hidden="true" />Hide</>}
              </Button>
            )}
            {canModerate && c.is_hidden && c.hidden_by_rule && (
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("undo", `/api/social/comments/${c.id}`, json({ undo_rule_hide: true }, "PATCH"), "Rule undone — the comment shows again.")}>
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />Undo rule
              </Button>
            )}
            {canModerate && c.kind === "comment" && c.channel === "instagram" && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setConfirmCommentsOff(true)}><MessageSquareOff className="h-3.5 w-3.5" aria-hidden="true" />Comments off</Button>}
            {canModerate && c.kind === "comment" && <Button size="sm" variant="ghost" className="text-rose-700" disabled={busy !== null} onClick={() => setConfirmDelete(true)}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />Delete</Button>}
          </div>
        </div>

        {/* Composer */}
        {canReply && (
          <div className="border-t border-slate-200 bg-white px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
            {lockedBy && <p className="mb-2 rounded-lg bg-indigo-50 px-3 py-1.5 text-[12px] text-indigo-800" role="status">{lockedBy} is replying to this comment.</p>}
            <div className="flex flex-wrap items-center gap-2">
              <div role="tablist" aria-label="Reply type" className="flex rounded-lg bg-slate-100 p-0.5">
                <button type="button" role="tab" aria-selected={mode === "reply"} onClick={() => setMode("reply")} className={cn("rounded-md px-2.5 py-1 text-[12px] font-semibold", mode === "reply" ? "bg-white shadow-sm" : "text-slate-500")}>Public reply</button>
                <button type="button" role="tab" aria-selected={mode === "private"} disabled={!c.can_private_reply} onClick={() => setMode("private")}
                  className={cn("rounded-md px-2.5 py-1 text-[12px] font-semibold disabled:opacity-50", mode === "private" ? "bg-white shadow-sm" : "text-slate-500")}
                  title={c.can_private_reply ? undefined : c.private_replied ? "Already sent" : "Only within 7 days of the comment"}>Private message</button>
              </div>
              <span className="text-[11px] text-slate-400">{mode === "private" ? "One private message, within 7 days; their answer continues in the Inbox." : `Shows under the ${c.kind === "mention" ? "mention" : "post"}.`}</span>
            </div>
            {saved.length > 0 && (
              <div className="scroll-styled mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
                {saved.map((r) => (
                  <button key={r.id} type="button" onClick={() => setText(r.body.slice(0, max))} title={r.body}
                    className="shrink-0 rounded-full border border-slate-200 px-2.5 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50">
                    {r.personal && <Bookmark className="mr-1 inline h-3 w-3" aria-hidden="true" />}{r.title}
                  </button>
                ))}
              </div>
            )}
            <label htmlFor={`reply-${c.id}`} className="sr-only">{mode === "private" ? "Private message" : "Public reply"}</label>
            <textarea id={`reply-${c.id}`} ref={boxRef} value={text} onChange={(e) => setText(e.target.value)} maxLength={max} rows={2} autoComplete="off"
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send() } if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur() }}
              placeholder={mode === "private" ? "A private message to this person…" : "Your public reply…"}
              className="mt-2 w-full resize-y rounded-lg border border-slate-200 px-3 py-2 text-[14px] text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300" />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void suggest()}>
                {busy === "suggest" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}Suggest
              </Button>
              {text.trim() && <Button size="sm" variant="ghost" onClick={() => void saveAsReply()}><Plus className="h-3.5 w-3.5" aria-hidden="true" />Save reply</Button>}
              <span className="text-[11px] tabular-nums text-slate-400">{max - text.length}</span>
              <label className="ml-auto flex items-center gap-1.5 text-[12px] text-slate-600">
                <input type="checkbox" checked={markDone} onChange={(e) => { setMarkDone(e.target.checked); try { localStorage.setItem(MARK_DONE_KEY, e.target.checked ? "1" : "0") } catch { /* private window */ } }} />
                Next comment after sending
              </label>
              <Button size="sm" disabled={!text.trim() || busy !== null || Boolean(lockedBy)} onClick={send}>
                {busy === mode ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Send className="h-3.5 w-3.5" aria-hidden="true" />}
                {mode === "private" ? "Send privately" : "Post reply"}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* Right rail (xl) */}
      <aside aria-label="About this comment" className="hidden min-h-0 flex-col gap-3 overflow-y-auto border-l border-slate-200 bg-white p-4 xl:flex">
        <div>
          <p className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">Commenter</p>
          <p className="mt-1 text-[14px] font-semibold text-slate-900">{name(c)}</p>
          {c.from_username && c.from_name && <p className="text-[12px] text-slate-500">@{c.from_username}</p>}
          <p className="mt-2 text-[11.5px] leading-relaxed text-slate-500">
            {c.contact_id ? "Already a contact." : c.channel === "instagram" ? "Instagram shares only the @username of someone who commented. Their profile shows in the Inbox once they message you." : "Facebook shares only the name of someone who commented."}
          </p>
          {c.contact_id && <Link href={`/contacts?open=${encodeURIComponent(c.contact_id)}`} className="mt-2 inline-block text-[12px] font-semibold text-indigo-700 underline">Open contact</Link>}
        </div>
        {c.sentiment && (
          <div className="rounded-xl border border-slate-200 p-3">
            <p className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">AI read</p>
            <p className="mt-1 text-[13px] font-semibold capitalize text-slate-800">{c.sentiment}{c.intent ? ` · ${c.intent}` : ""}{c.lang ? ` · ${c.lang}` : ""}</p>
            {c.ai_confidence != null && (
              <div className="mt-2 h-1.5 rounded-full bg-slate-100" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(c.ai_confidence * 100)} aria-label="Confidence">
                <div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.round(c.ai_confidence * 100)}%` }} />
              </div>
            )}
            {c.ai_reason && <p className="mt-2 text-[11.5px] leading-relaxed text-slate-500">{c.ai_reason}</p>}
            {canReply && (
              <label className="mt-2 block text-[11.5px] text-slate-500">Wrong? Change
                <select className="mt-1 h-8 w-full rounded-lg border border-slate-200 px-2 text-[12px] text-slate-700" defaultValue=""
                  onChange={(e) => { const [k, v] = e.target.value.split(":"); if (k && v) void act("ai-fix", `/api/social/comments/${c.id}`, json({ [k]: v }, "PATCH"), "Thanks — reading corrected.") }}>
                  <option value="">Choose the right reading…</option>
                  <optgroup label="Feeling">{["positive", "neutral", "negative"].map((x) => <option key={x} value={`sentiment:${x}`}>{x}</option>)}</optgroup>
                  <optgroup label="About">{["question", "price", "registration", "complaint", "praise", "spam", "abuse", "other"].map((x) => <option key={x} value={`intent:${x}`}>{x}</option>)}</optgroup>
                </select>
              </label>
            )}
          </div>
        )}
        {c.assigned_name && <p className="text-[12px] text-slate-600">Assigned to <span className="font-semibold">{c.assigned_name}</span></p>}
      </aside>

      <ConfirmDialog open={confirmCommentsOff} title="Turn off comments on this post?"
        description="Nobody can add new comments to this Instagram post until you turn them on again in Instagram." confirmLabel="Turn off"
        onCancel={() => setConfirmCommentsOff(false)}
        onConfirm={() => { setConfirmCommentsOff(false); void act("comments-off", `/api/social/comments/${c.id}/post-comments`, json({ enabled: false }), "Comments turned off on this post.") }} />
      <ConfirmDialog open={confirmDelete} title="Delete this comment?" description={`It is removed from ${CHANNEL_LABEL[c.channel]} for everyone. This cannot be undone.`}
        confirmLabel="Delete" variant="destructive" onCancel={() => setConfirmDelete(false)}
        onConfirm={() => { setConfirmDelete(false); void act("delete", `/api/social/comments/${c.id}`, { method: "DELETE" }, "Comment deleted.", { thenDone: true }) }} />
    </>
  )
}

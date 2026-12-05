"use client"

/**
 * Reel ROI: every Instagram / Facebook post from views to money, from
 * GET /api/reports/reel-roi. A sortable table (scrolls inside its own box
 * on phones), totals on top, and a side sheet per post with its funnel and
 * the leads it brought (names only, linked to the lead page).
 *
 * Only the newest response writes to the screen (loadSeq); date typing is
 * debounced; a failed load shows a short message with Retry.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { ArrowDown, ArrowUp, ExternalLink, ImageIcon, RefreshCw, TrendingUp } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState } from "@/components/ui/empty-state"
import { ErrorBanner } from "@/components/ui/error-banner"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { count, money, DASH } from "./post-metrics"

interface Money { currency: string; amount: number }
interface FunnelStep { key: string; label: string; value: number | null; pctOfPrev: number | null }
interface Row {
  key: string; channel: "instagram" | "facebook"; postId: string
  caption: string | null; permalink: string | null; picture: string | null; mediaType: string | null; publishedAt: string | null
  views: number | null; reach: number | null; likes: number | null; likesFromAd: number | null; shares: number | null; saves: number | null
  comments: number; commenters: number; dms: number
  gate: { shown: number; tapped: number; followed: number; delivered: number; opened: number }
  contacts: number; leads: number; leadsTagged: number; won: number; records: number; buyers: number
  payments: number; orders: number; wonDeals: number
  revenue: Money[]; revenueMain: number; promoted: boolean; spend: number | null; spendCurrency: string | null
  costPerLead: number | null; costPerSale: number | null; revenuePer1kViews: number | null; roas: number | null
  funnel: FunnelStep[]; leadList: Array<{ id: string; name: string }>
}
interface Resp {
  period: { firstDay: string; lastDay: string; timeZone: string }
  currency: string; attributionDays: number; gateAvailable: boolean; notes: string[]
  rows: Row[]
  totals: { posts: number; views: number | null; leads: number; buyers: number; revenueMain: number; revenue: Money[]; spend: number | null; spendCurrency: string | null; costPerLead: number | null; costPerSale: number | null; revenuePer1kViews: number | null }
}

type Period = "month" | "week" | "today" | "custom"
type SortKey = "revenueMain" | "leads" | "comments" | "views" | "buyers" | "spend" | "costPerLead" | "revenuePer1kViews"
const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: "revenueMain", label: "Revenue" }, { key: "leads", label: "Leads" }, { key: "buyers", label: "Paid" },
  { key: "comments", label: "Comments" }, { key: "views", label: "Views" }, { key: "spend", label: "Ad spend" },
  { key: "costPerLead", label: "Cost per lead" }, { key: "revenuePer1kViews", label: "Revenue per 1k views" },
]
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** A post date in the business's time zone (rule 10). */
function dayText(iso: string, timeZone?: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  try { return d.toLocaleDateString(undefined, { timeZone, day: "numeric", month: "short", year: "numeric" }) } catch { return d.toLocaleDateString() }
}
const pctText = (v: number | null) => (v === null ? DASH : `${v}%`)

export function ReelRoiTab() {
  const [period, setPeriod] = useState<Period>("month")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [channel, setChannel] = useState<"all" | "instagram" | "facebook">("all")
  const [sort, setSort] = useState<{ key: SortKey; dir: "desc" | "asc" }>({ key: "revenueMain", dir: "desc" })
  const [data, setData] = useState<Resp | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState<Row | null>(null)
  const loadSeq = useRef(0)

  const qs = useMemo(() => {
    const p = new URLSearchParams({ period, channel })
    if (period === "custom") { p.set("from", from); p.set("to", to) }
    return p.toString()
  }, [period, from, to, channel])
  const ready = period !== "custom" || (DAY.test(from) && DAY.test(to))

  const load = useCallback(async (refresh = false) => {
    if (!ready) return
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    try {
      const res = await apiFetch(`/api/reports/reel-roi?${qs}${refresh ? "&refresh=1" : ""}`, { cache: "no-store", timeoutMs: 60_000 })
      const body = (await res.json()) as Resp
      if (seq !== loadSeq.current) return
      setData({ ...body, rows: Array.isArray(body?.rows) ? body.rows : [], notes: Array.isArray(body?.notes) ? body.notes : [] })
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error("[reel-roi] load failed", err)
      setError(errorText(err, "Could not load the Reel ROI ledger."))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [qs, ready])

  // Date typing is debounced; picking a period or channel loads at once.
  useEffect(() => {
    const t = setTimeout(() => { void load() }, period === "custom" ? 400 : 0)
    return () => clearTimeout(t)
  }, [load, period])

  const rows = useMemo(() => {
    const list = [...(data?.rows ?? [])]
    const v = (r: Row) => r[sort.key] as number | null
    list.sort((a, b) => {
      const x = v(a), y = v(b)
      if (x === null && y === null) return 0
      if (x === null) return 1 // unknowns last either way
      if (y === null) return -1
      return sort.dir === "desc" ? y - x : x - y
    })
    return list
  }, [data, sort])

  const cur = data?.currency ?? null
  const t = data?.totals

  function headSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: "desc" }))
  }
  return (
    <div className="mx-auto w-full max-w-6xl min-w-0 space-y-4 p-4 sm:p-6">
      <div>
        <h2 className="text-[15px] font-semibold text-slate-800">Reel ROI</h2>
        <p className="text-[12.5px] text-slate-600">
          Each post from views to money. Leads, registrations and payments count for the post a person first commented on, up to {data?.attributionDays ?? 30} days after.
        </p>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-card p-3 shadow-card">
        <div className="min-w-[140px] flex-1 sm:flex-none">
          <Label className="mb-1 block text-[11.5px] text-slate-500">Period</Label>
          <Select value={period} onValueChange={(v) => setPeriod((v as Period) ?? "month")}>
            <SelectTrigger className="h-8 w-full text-[13px]" aria-label="Period"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="month">This month</SelectItem>
              <SelectItem value="week">This week</SelectItem>
              <SelectItem value="today">Today</SelectItem>
              <SelectItem value="custom">Your own dates</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {period === "custom" && (
          <>
            <div className="min-w-[140px] flex-1 sm:flex-none">
              <Label htmlFor="roi-from" className="mb-1 block text-[11.5px] text-slate-500">From</Label>
              <Input id="roi-from" name="roi-from" autoComplete="off" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-8 text-[13px]" />
            </div>
            <div className="min-w-[140px] flex-1 sm:flex-none">
              <Label htmlFor="roi-to" className="mb-1 block text-[11.5px] text-slate-500">To</Label>
              <Input id="roi-to" name="roi-to" autoComplete="off" type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-8 text-[13px]" />
            </div>
          </>
        )}
        <div className="min-w-[140px] flex-1 sm:flex-none">
          <Label className="mb-1 block text-[11.5px] text-slate-500">Channel</Label>
          <Select value={channel} onValueChange={(v) => setChannel((v as typeof channel) ?? "all")}>
            <SelectTrigger className="h-8 w-full text-[13px]" aria-label="Channel"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All channels</SelectItem>
              <SelectItem value="instagram">Instagram</SelectItem>
              <SelectItem value="facebook">Facebook</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-[140px] flex-1 sm:flex-none">
          <Label className="mb-1 block text-[11.5px] text-slate-500">Sort by</Label>
          <Select value={sort.key} onValueChange={(v) => setSort({ key: (v as SortKey) ?? "revenueMain", dir: "desc" })}>
            <SelectTrigger className="h-8 w-full text-[13px]" aria-label="Sort by"><SelectValue /></SelectTrigger>
            <SelectContent>{SORTS.map((s) => <SelectItem key={s.key} value={s.key}>{s.label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={loading || !ready}>
          <RefreshCw className={loading ? "animate-spin" : undefined} aria-hidden />
          {loading ? "Loading…" : "Refresh"}
        </Button>
      </div>

      {!ready && <p className="text-[12.5px] text-slate-600">Pick a start and an end date.</p>}
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      {/* Totals */}
      {loading && !data ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4"><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /></div>
      ) : t ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Posts" value={count(t.posts)} />
          <Stat label="Views" value={count(t.views)} />
          <Stat label="Leads" value={count(t.leads)} />
          <Stat label="Paid" value={count(t.buyers)} />
          <Stat label="Revenue" value={money(t.revenueMain, cur)} hint={t.revenue.filter((m) => m.currency !== cur).map((m) => money(m.amount, m.currency)).join(" + ") || undefined} />
          <Stat label="Cost per lead" value={money(t.costPerLead, t.spendCurrency)} hint={t.spend != null ? `Ad spend ${money(t.spend, t.spendCurrency)}` : undefined} />
        </div>
      ) : null}

      {/* Table */}
      {data && !error && rows.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-card shadow-card">
          <EmptyState icon={<TrendingUp />} title="No posts in this period" description="Posts with comments, or posts published in these dates, show up here. Try a longer period." />
        </div>
      ) : rows.length > 0 ? (
        <div className={`overflow-x-auto rounded-xl border border-slate-200 bg-card shadow-card ${loading ? "opacity-60" : ""}`} aria-busy={loading}>
          <Table className="min-w-[860px] text-[13px]">
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-[220px]">Post</TableHead>
                <SortHead sort={sort} onSort={headSort} k="views">Views</SortHead>
                <SortHead sort={sort} onSort={headSort} k="comments">Comments</SortHead>
                <TableHead className="text-right">DMs</TableHead>
                <SortHead sort={sort} onSort={headSort} k="leads">Leads</SortHead>
                <SortHead sort={sort} onSort={headSort} k="buyers">Paid</SortHead>
                <SortHead sort={sort} onSort={headSort} k="revenueMain">Revenue</SortHead>
                <SortHead sort={sort} onSort={headSort} k="spend">Ad spend</SortHead>
                <SortHead sort={sort} onSort={headSort} k="costPerLead">Cost / lead</SortHead>
                <SortHead sort={sort} onSort={headSort} k="revenuePer1kViews">Rev / 1k views</SortHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.key}>
                  <TableCell>
                    <button type="button" onClick={() => setOpen(r)} className="flex w-full min-w-0 items-center gap-2.5 rounded-lg text-left hover:text-primary">
                      <Thumb src={r.picture} />
                      <span className="min-w-0">
                        <span className="block truncate font-medium text-slate-800">{r.caption?.trim() || (r.channel === "instagram" ? "Instagram post" : "Facebook post")}</span>
                        <span className="block text-[11.5px] text-slate-500">
                          {r.channel === "instagram" ? "Instagram" : "Facebook"}{r.mediaType === "REEL" ? " · Reel" : ""}{r.promoted ? " · Promoted" : ""}
                        </span>
                      </span>
                    </button>
                  </TableCell>
                  <Num>{count(r.views ?? r.reach)}</Num>
                  <Num>{count(r.comments)}</Num>
                  <Num>{count(r.dms)}</Num>
                  <Num>{count(r.leads)}</Num>
                  <Num>{count(r.buyers)}</Num>
                  <Num>{money(r.revenueMain, cur)}</Num>
                  <Num>{money(r.spend, r.spendCurrency)}</Num>
                  <Num>{money(r.costPerLead, r.spendCurrency)}</Num>
                  <Num>{money(r.revenuePer1kViews, cur)}</Num>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      {data && data.notes.length > 0 && (
        <ul className="space-y-1 text-[11.5px] text-slate-500">
          {[...new Set(data.notes)].map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}

      <Sheet open={open !== null} onOpenChange={(o) => { if (!o) setOpen(null) }}>
        <SheetContent side="right" className="w-full overflow-y-auto overscroll-contain sm:max-w-md">
          {open && <PostDetail row={open} currency={cur} gateAvailable={Boolean(data?.gateAvailable)} days={data?.attributionDays ?? 30} timeZone={data?.period?.timeZone} />}
        </SheetContent>
      </Sheet>
    </div>
  )
}

function SortHead({ k, sort, onSort, children }: { k: SortKey; sort: { key: SortKey; dir: "desc" | "asc" }; onSort: (k: SortKey) => void; children: React.ReactNode }) {
  return (
    <TableHead className="text-right" aria-sort={sort.key === k ? (sort.dir === "desc" ? "descending" : "ascending") : "none"}>
      <button type="button" onClick={() => onSort(k)} className="inline-flex items-center gap-1 font-semibold hover:text-slate-800">
        {children}
        {sort.key === k && (sort.dir === "desc" ? <ArrowDown className="h-3.5 w-3.5" aria-hidden /> : <ArrowUp className="h-3.5 w-3.5" aria-hidden />)}
      </button>
    </TableHead>
  )
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-slate-200 bg-card p-3 shadow-card">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-0.5 truncate text-[16px] font-semibold tabular-nums text-slate-800">{value}</p>
      {hint && <p className="truncate text-[11px] text-slate-500">{hint}</p>}
    </div>
  )
}

function Num({ children }: { children: React.ReactNode }) {
  return <TableCell className="text-right tabular-nums">{children}</TableCell>
}

function Thumb({ src, size = 40 }: { src: string | null; size?: number }) {
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" width={size} height={size} loading="lazy" className="shrink-0 rounded-lg bg-slate-100 object-cover" style={{ width: size, height: size }} />
  ) : (
    <span className="flex shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-400" style={{ width: size, height: size }}>
      <ImageIcon className="h-4 w-4" aria-hidden />
    </span>
  )
}

function PostDetail({ row, currency, gateAvailable, days, timeZone }: { row: Row; currency: string | null; gateAvailable: boolean; days: number; timeZone?: string }) {
  const top = Math.max(1, ...row.funnel.map((s) => s.value ?? 0))
  const title = row.caption?.trim() || (row.channel === "instagram" ? "Instagram post" : "Facebook post")
  return (
    <div className="space-y-5 p-4">
      <SheetHeader className="p-0">
        <div className="flex items-start gap-3">
          <Thumb src={row.picture} size={64} />
          <div className="min-w-0">
            <SheetTitle className="line-clamp-2 break-words text-[14px] font-semibold text-slate-800">{title}</SheetTitle>
            <SheetDescription className="text-[12px] text-slate-500">
              {row.channel === "instagram" ? "Instagram" : "Facebook"}
              {row.publishedAt ? ` · ${dayText(row.publishedAt, timeZone)}` : ""}
            </SheetDescription>
            {row.permalink && (
              <a href={row.permalink} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 text-[12px] font-semibold text-primary hover:underline">
                Open post <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            )}
          </div>
        </div>
      </SheetHeader>

      <section aria-label="Funnel">
        <h3 className="mb-2 text-[13px] font-semibold text-slate-800">Funnel</h3>
        <ol className="space-y-2">
          {row.funnel.map((s) => (
            <li key={s.key}>
              <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                <span className="text-slate-600">{s.label}</span>
                <span className="tabular-nums text-slate-800">
                  {count(s.value)}{s.pctOfPrev !== null && <span className="ml-1.5 text-[11px] text-slate-500">{pctText(s.pctOfPrev)}</span>}
                </span>
              </div>
              <div className="mt-1 h-2 overflow-hidden rounded-full bg-slate-100">
                <div className="h-full rounded-full bg-primary" style={{ width: `${s.value ? Math.max(2, (s.value / top) * 100) : 0}%` }} />
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section aria-label="Numbers" className="grid grid-cols-2 gap-2 text-[12.5px]">
        <Pair k="Reach" v={count(row.reach)} />
        <Pair k="Likes" v={count(row.likes)} />
        {row.likesFromAd !== null && <Pair k="Likes from the ad" v={count(row.likesFromAd)} />}
        <Pair k="Shares" v={count(row.shares)} />
        <Pair k="Saves" v={count(row.saves)} />
        <Pair k="Private DMs sent" v={count(row.dms)} />
        <Pair k="Leads tagged from comments" v={count(row.leadsTagged)} />
        <Pair k="Won leads" v={count(row.won)} />
        <Pair k="Payments" v={count(row.payments)} />
        <Pair k="Orders" v={count(row.orders)} />
        <Pair k="Won deals" v={count(row.wonDeals)} />
        <Pair k="Ad spend" v={money(row.spend, row.spendCurrency)} />
        <Pair k="Cost per sale" v={money(row.costPerSale, row.spendCurrency)} />
        <Pair k="Return on ad spend" v={row.roas === null ? DASH : `${row.roas}×`} />
        <Pair k="Revenue" v={row.revenue.length ? row.revenue.map((m) => money(m.amount, m.currency)).join(" + ") : money(0, currency)} />
      </section>

      {gateAvailable && (
        <section aria-label="Follow gate" className="grid grid-cols-2 gap-2 text-[12.5px]">
          <h3 className="col-span-2 text-[13px] font-semibold text-slate-800">Follow gate</h3>
          <Pair k="Shown" v={count(row.gate.shown)} />
          <Pair k="Tapped" v={count(row.gate.tapped)} />
          <Pair k="Followed" v={count(row.gate.followed)} />
          <Pair k="Delivered" v={count(row.gate.delivered)} />
          <Pair k="Opened" v={count(row.gate.opened)} />
        </section>
      )}

      <section aria-label="Leads">
        <h3 className="mb-1 text-[13px] font-semibold text-slate-800">Leads from this post</h3>
        <p className="mb-2 text-[11.5px] text-slate-500">Attributed by first comment: the person&apos;s first comment in the period was on this post, and the lead came within {days} days.</p>
        {row.leadList.length === 0 ? (
          <p className="text-[12.5px] text-slate-600">No leads yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {row.leadList.map((l) => (
              <li key={l.id}>
                <Link href={`/leads/${encodeURIComponent(l.id)}`} className="block truncate px-3 py-2 text-[13px] text-slate-800 hover:bg-slate-50 hover:text-primary">{l.name}</Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function Pair({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-slate-50 px-2.5 py-1.5">
      <p className="truncate text-[11px] text-slate-500">{k}</p>
      <p className="truncate font-semibold tabular-nums text-slate-800">{v}</p>
    </div>
  )
}

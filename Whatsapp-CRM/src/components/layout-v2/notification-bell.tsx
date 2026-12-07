"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { toast } from "sonner"
import { AlarmClock, Bell, CalendarClock, CheckCheck, Headset, Info, Loader2, PhoneCall, PhoneMissed, PhoneOff, Sparkles, UserPlus } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { everyWhileVisible } from "@/lib/visible-interval"
import type { Bell as BellData, BellKey } from "@/lib/notifications/bell"
import { cn } from "@/lib/utils"
import { makeSharedLoader } from "@/lib/notifications/bell-client"
import { whenLabel } from "@/lib/notifications/alert-time"
import type { AlertItem } from "@/lib/notifications/member-notifications"
import type { AlertKind } from "@/lib/notifications/member-alerts"
import { useNow } from "@/hooks/use-now"

/** Once a minute is fresh enough for counts; the alerts that must ring
 *  (calls, offers, call-backs) have their own channels. */
const POLL_MS = 60_000

/** One request for every bell on screen (bell-client.ts). */
const loadBellShared = makeSharedLoader(async () => {
  const res = await apiFetch("/api/notifications/bell", { cache: "no-store" })
  return (await res.json()) as BellData
})

/** The stored alerts (what Lead AI and the team sent this person), newest first. */
type StoredAlert = AlertItem & { date_label?: string | null }
interface AlertsData {
  items: StoredAlert[]
  next: string | null
  unread: number
}

const loadAlertsShared = makeSharedLoader(async () => {
  const res = await apiFetch("/api/notifications/alerts", { cache: "no-store" })
  return (await res.json()) as AlertsData
})

const ALERT_ICON: Record<AlertKind, typeof Bell> = {
  lead_assigned: UserPlus,
  customer_wants_person: Headset,
  callback_booked: PhoneCall,
  callback_cancelled: PhoneOff,
  callback_moved: CalendarClock,
  lead_ai_decision: Sparkles,
  reminder: AlarmClock,
  system: Info,
}

const ICON: Record<BellKey, typeof Bell> = {
  overdue: AlarmClock,
  today: CalendarClock,
  new: UserPlus,
  missed: PhoneMissed,
}
const TONE: Record<BellKey, string> = {
  overdue: "text-rose-700 bg-rose-50",
  today: "text-amber-700 bg-amber-50",
  new: "text-indigo-700 bg-indigo-50",
  missed: "text-violet-700 bg-violet-50",
}

export function badgeText(total: number): string {
  return total > 99 ? "99+" : String(total)
}

/**
 * The bell: what is waiting for this person right now, as live counts.
 * Each row opens the list behind its number.
 */
export function NotificationBell({ className, side = "bottom", align = "end" }: {
  className?: string
  side?: "bottom" | "right"
  align?: "start" | "end"
}) {
  const [data, setData] = useState<BellData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [alerts, setAlerts] = useState<AlertsData | null>(null)
  const [alertsError, setAlertsError] = useState<string | null>(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const [markAllBusy, setMarkAllBusy] = useState(false)
  const now = useNow(60_000)
  const [open, setOpen] = useState(false)
  const pathname = usePathname()
  const loadSeq = useRef(0)
  const readInFlight = useRef(new Set<string>())

  const load = useCallback(async (force = false) => {
    const seq = ++loadSeq.current
    // The stored alerts and the live counts load side by side: one failing never hides the other.
    const [counts, stored] = await Promise.allSettled([loadBellShared(force), loadAlertsShared(force)])
    if (seq !== loadSeq.current) return
    if (counts.status === "fulfilled") {
      const body = counts.value
      setData({ items: Array.isArray(body?.items) ? body.items : [], total: Number(body?.total) || 0 })
      setError(null)
    } else {
      console.error("[notification-bell] load failed", counts.reason)
      setError(errorText(counts.reason, "Could not load notifications."))
    }
    if (stored.status === "fulfilled") {
      const body = stored.value
      const fresh = Array.isArray(body?.items) ? body.items : []
      // The poll brings page 1: merge it in, so older pages the person already loaded stay.
      setAlerts((prev) => {
        const unread = Number(body?.unread) || 0
        if (!prev) return { items: fresh, next: body?.next ?? null, unread }
        const freshIds = new Set(fresh.map((i) => i.id))
        const older = prev.items.filter((i) => !freshIds.has(i.id))
        return { items: [...fresh, ...older], next: older.length > 0 ? prev.next : body?.next ?? null, unread }
      })
      setAlertsError(null)
    } else {
      console.error("[notification-bell] alerts load failed", stored.reason)
      setAlertsError(errorText(stored.reason, "Could not load your alerts."))
    }
  }, [])

  async function loadMore() {
    if (!alerts?.next || moreBusy) return
    const seq = loadSeq.current
    setMoreBusy(true)
    try {
      const res = await apiFetch(`/api/notifications/alerts?before=${encodeURIComponent(alerts.next)}`, { cache: "no-store" })
      const body = (await res.json()) as AlertsData
      // A refresh that landed meanwhile replaced the list: this older page no longer fits it.
      if (seq !== loadSeq.current) return
      setAlerts((prev) => {
        if (!prev) return prev
        const have = new Set(prev.items.map((i) => i.id))
        return { items: [...prev.items, ...(body.items ?? []).filter((i) => !have.has(i.id))], next: body.next ?? null, unread: prev.unread }
      })
    } catch (err) {
      console.error("[notification-bell] load more failed", err)
      toast.error(errorText(err, "Could not load older alerts."))
    } finally {
      setMoreBusy(false)
    }
  }

  async function markRead(a: StoredAlert) {
    if (!a.unread || readInFlight.current.has(a.id)) return
    readInFlight.current.add(a.id)
    try {
      await apiFetch(`/api/notifications/alerts/${a.id}/read`, { method: "POST" })
      setAlerts((prev) => {
        if (!prev) return prev
        // Take one off the count only if this alert was still unread in what is on screen now.
        const wasUnread = prev.items.some((i) => i.id === a.id && i.unread)
        return {
          ...prev,
          items: prev.items.map((i) => (i.id === a.id ? { ...i, unread: false } : i)),
          unread: wasUnread ? Math.max(0, prev.unread - 1) : prev.unread,
        }
      })
      // The shared 5-second copy still says "unread": replace it, or the next page change brings the dot back.
      void load(true)
    } catch (err) {
      console.error("[notification-bell] mark read failed", err)
      toast.error(errorText(err, "Could not mark that alert as read."))
    } finally {
      readInFlight.current.delete(a.id)
    }
  }

  async function markAllRead() {
    if (markAllBusy || !alerts?.unread) return
    setMarkAllBusy(true)
    try {
      await apiFetch("/api/notifications/alerts/read-all", { method: "POST" })
      setAlerts((prev) => (prev ? { ...prev, items: prev.items.map((i) => ({ ...i, unread: false })), unread: 0 } : prev))
      void load(true)
    } catch (err) {
      console.error("[notification-bell] mark all read failed", err)
      toast.error(errorText(err, "Could not mark your alerts as read."))
    } finally {
      setMarkAllBusy(false)
    }
  }

  // Once a minute while the tab is visible. The first load is the
  // page-change effect below, which also runs on mount.
  useEffect(() => everyWhileVisible(() => void load(), POLL_MS), [load])

  // Moving to another page refreshes the counts (and loads on mount).
  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(t)
  }, [pathname, load])

  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) void load(true) // opening the bell shows fresh numbers
  }

  const unreadAlerts = alerts?.unread ?? 0
  const items = data?.items ?? []
  // The badge counts stored unread alerts plus follow-ups and missed calls. "New leads for you" is still listed
  // below but not added: the stored "a lead was given to you" alert already covers the same lead.
  const total = unreadAlerts + items.filter((i) => i.key !== "new").reduce((n, i) => n + (Number(i.count) || 0), 0)
  const storedAlerts = alerts?.items ?? []
  const label = total > 0 ? `Notifications: ${total} waiting` : "Notifications"

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        aria-label={label}
        className={cn(
          "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800",
          className,
        )}
      >
        <Bell className="h-[18px] w-[18px]" aria-hidden="true" />
        {total > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-bold leading-none text-white tabular-nums ring-2 ring-white"
          >
            {badgeText(total)}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent side={side} align={align} className="w-[min(22rem,calc(100vw-2rem))] gap-0 bg-white p-0 text-slate-900">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2.5">
          <p className="text-[13px] font-semibold">Notifications</p>
          <p className="text-[11.5px] text-slate-500" aria-live="polite">{total > 0 ? `${total} waiting` : "All clear"}</p>
        </div>
        <div className="max-h-[min(32rem,70vh)] overflow-y-auto overscroll-contain">
          {/* ── Alerts: what the team and Lead AI sent this person ── */}
          <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Alerts</p>
            {unreadAlerts > 0 && (
              <button
                type="button"
                onClick={() => void markAllRead()}
                disabled={markAllBusy}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
              >
                {markAllBusy ? <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <CheckCheck className="h-3 w-3" aria-hidden="true" />}
                Mark all read
              </button>
            )}
          </div>
          {alertsError && <p className="px-3 py-2 text-[12.5px] text-rose-700" role="alert">{alertsError}</p>}
          {!alerts && !alertsError ? (
            <p className="px-3 py-3 text-[12.5px] text-slate-500" role="status">Loading…</p>
          ) : storedAlerts.length === 0 && !alertsError ? (
            <p className="px-3 py-3 text-[12.5px] text-slate-500">No alerts yet. Leads given to you and customers who need a person show up here.</p>
          ) : (
            <ul className="list-none p-1">
              {storedAlerts.map((a) => {
                const Icon = ALERT_ICON[a.kind] ?? Info
                const inner = (
                  <>
                    <span className="relative mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-slate-100 text-slate-600">
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      {a.unread && (
                        <span
                          aria-hidden="true"
                          className={cn("absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-white", a.urgent ? "bg-rose-600" : "bg-indigo-600")}
                        />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={cn("block break-words text-[13px] leading-snug text-slate-800", a.unread ? "font-semibold" : "font-normal")}>
                        {a.unread && <span className="sr-only">Unread. </span>}
                        {a.title}
                      </span>
                      {a.body && <span className="mt-0.5 line-clamp-1 block break-words text-[12px] text-slate-500">{a.body}</span>}
                    </span>
                    <span className="shrink-0 pt-0.5 text-[11px] text-slate-400">{whenLabel(a.created_at, a.date_label, now)}</span>
                  </>
                )
                const cls = "flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left hover:bg-slate-50"
                return (
                  <li key={a.id}>
                    {a.link ? (
                      <Link
                        href={a.link}
                        onClick={() => {
                          void markRead(a)
                          setOpen(false)
                        }}
                        className={cls}
                      >
                        {inner}
                      </Link>
                    ) : (
                      <button type="button" onClick={() => void markRead(a)} className={cls}>
                        {inner}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {alerts?.next && (
            <div className="px-3 pb-2">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={moreBusy}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-slate-200 px-2 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {moreBusy && <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                Load more
              </button>
            </div>
          )}

          {/* ── Live counts: the same numbers the dashboard and Tasks tab show ── */}
          <p className="border-t border-slate-100 px-3 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Waiting for you</p>
          {error && <p className="px-3 py-2 text-[12.5px] text-rose-700" role="alert">{error}</p>}
          {!data && !error ? (
            <p className="px-3 py-3 text-[12.5px] text-slate-500" role="status">Loading…</p>
          ) : items.length === 0 ? (
            <p className="px-3 py-3 text-[12.5px] text-slate-500">Nothing here for you.</p>
          ) : (
            <ul className="list-none p-1">
              {items.map((i) => {
                const Icon = ICON[i.key] ?? Bell
                return (
                  <li key={i.key}>
                    <Link
                      href={i.href}
                      onClick={() => setOpen(false)}
                      className="flex items-center gap-2.5 rounded-md px-2 py-2 text-[13px] hover:bg-slate-50"
                    >
                      <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-md", TONE[i.key])}>
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1 break-words text-slate-700">{i.label}</span>
                      <span className={cn("shrink-0 font-semibold tabular-nums", i.count > 0 ? "text-slate-900" : "text-slate-400")}>
                        {i.count.toLocaleString()}
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

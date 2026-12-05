"use client"

/**
 * Viral-reel guard: the private reply queue (migration 204).
 *
 * Meta allows 750 private replies per hour per Instagram account /
 * Facebook Page. When a post goes viral, automatic private replies wait
 * here and go out inside the hour's budget, questions and price /
 * registration interest first, emoji-only last.
 *
 *  - a budget bar per channel ("412 of 700 this hour, resets 14:00", time in
 *    the business time zone);
 *  - the waiting replies, best first, with Cancel / Send now (supervisor+);
 *  - the hourly limit and the "Check your DM 📩" spike reply (admin+).
 *
 * The server checks every role; `canAct` / `canEditSettings` only decide
 * which buttons are shown.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Inbox, Send, X } from "lucide-react"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { everyWhileVisible } from "@/lib/visible-interval"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { EmptyState } from "@/components/ui/empty-state"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

interface QueueItem {
  id: string; channel: "instagram" | "facebook"; status: string; priority: number; attempts: number
  last_error: string | null; created_at: string; sent_at: string | null
  from_name: string | null; comment_preview: string; reply_preview: string
}
interface ChannelBudget { channel: "instagram" | "facebook"; used: number; cap: number; resets_at: string; queued: number }
interface QueueData {
  ready: boolean; queued: QueueItem[]; recent: QueueItem[]; budget: ChannelBudget[]; spike: boolean
  settings: { hourly_cap: number; spike_public_reply: string | null }; timezone: string
}

const CHANNEL_NAME: Record<string, string> = { instagram: "Instagram", facebook: "Facebook" }
const PRIORITY_LABEL: Record<number, { text: string; cls: string }> = {
  3: { text: "Question or interest", cls: "bg-indigo-50 text-indigo-700" },
  2: { text: "Text", cls: "bg-slate-100 text-slate-700" },
  1: { text: "Emoji only", cls: "bg-amber-50 text-amber-800" },
}
const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  sent: { text: "Sent", cls: "bg-emerald-50 text-emerald-700" },
  failed: { text: "Not sent", cls: "bg-rose-50 text-rose-700" },
}

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`
}

/** "14:00" in the business time zone (rule 10: never the browser's own zone for business times). */
function clock(iso: string, timeZone: string): string {
  try {
    return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone })
  } catch {
    return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
  }
}

export function CommentsQueuePanel({ canAct = false, canEditSettings = false }: { canAct?: boolean; canEditSettings?: boolean }) {
  const [data, setData] = useState<QueueData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmCancel, setConfirmCancel] = useState<QueueItem | null>(null)
  const [cap, setCap] = useState("")
  const [spikeText, setSpikeText] = useState("")
  const [saving, setSaving] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const loadSeq = useRef(0)
  const settingsTouched = useRef(false)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const res = await apiFetch("/api/social/comments/queue")
      const d = (await res.json()) as QueueData
      if (seq !== loadSeq.current) return
      setData(d)
      setLoadError(null)
      if (!settingsTouched.current) {
        setCap(String(d.settings?.hourly_cap ?? 700))
        setSpikeText(d.settings?.spike_public_reply ?? "")
      }
    } catch (err) {
      if (seq !== loadSeq.current) return
      console.error("[comments-queue] load failed:", err)
      setLoadError(errorText(err, "Couldn't load the reply queue."))
    }
  }, [])

  useEffect(() => {
    void load()
    return everyWhileVisible(() => { void load() }, 20_000)
  }, [load])

  async function act(item: QueueItem, action: "cancel" | "send_now") {
    if (busyId) return
    setBusyId(item.id)
    try {
      await apiFetch("/api/social/comments/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id: item.id }),
      })
      toast.success(action === "cancel" ? "Reply cancelled" : "Private reply sent")
    } catch (err) {
      console.error("[comments-queue] action failed:", err)
      toast.error(errorText(err, action === "cancel" ? "Couldn't cancel the reply." : "Couldn't send the reply."))
    } finally {
      setBusyId(null)
      void load()
    }
  }

  async function saveSettings(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    const n = Number(cap)
    if (!Number.isInteger(n) || n < 50 || n > 750) {
      setSettingsError("The hourly limit must be a whole number from 50 to 750.")
      return
    }
    const text = spikeText.trim()
    if (text.length > 300) {
      setSettingsError("The “check your DM” reply can be at most 300 characters.")
      return
    }
    setSettingsError(null)
    setSaving(true)
    try {
      const res = await apiFetch("/api/social/comments/queue", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hourly_cap: n, spike_public_reply: text || null }),
      })
      const saved = (await res.json()) as QueueData["settings"]
      settingsTouched.current = false
      setCap(String(saved.hourly_cap))
      setSpikeText(saved.spike_public_reply ?? "")
      setData((d) => (d ? { ...d, settings: saved } : d))
      toast.success("Queue settings saved")
      void load()
    } catch (err) {
      console.error("[comments-queue] settings save failed:", err)
      setSettingsError(errorText(err, "Couldn't save the settings."))
    } finally {
      setSaving(false)
    }
  }

  if (!data) {
    return (
      <section aria-labelledby="cq-title" className="space-y-3 p-4">
        <h2 id="cq-title" className="text-[15px] font-semibold text-slate-900">Private reply queue</h2>
        {loadError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-[12.5px] text-rose-700">
            <span className="min-w-0 flex-1">{loadError}</span>
            <Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button>
          </div>
        ) : (
          <p className="text-[12.5px] text-slate-500" role="status">Loading…</p>
        )}
      </section>
    )
  }

  const budget = Array.isArray(data.budget) ? data.budget : []
  const queued = Array.isArray(data.queued) ? data.queued : []
  const recent = Array.isArray(data.recent) ? data.recent : []
  const tz = data.timezone || "Asia/Kolkata"

  return (
    <section aria-labelledby="cq-title" className="min-w-0 space-y-5 p-4">
      <div className="space-y-1">
        <h2 id="cq-title" className="text-[15px] font-semibold text-slate-900">Private reply queue</h2>
        <p className="text-[12.5px] leading-relaxed text-slate-500">
          Meta allows 750 private replies an hour per account. When a post gets many comments, automatic replies wait here and go out within the limit: questions and price or registration interest first, emoji-only last.
        </p>
        {loadError && <p role="alert" className="text-[12px] text-rose-700">{loadError}</p>}
        {!data.ready && (
          <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800">The reply queue is not set up on this server yet. Automatic replies are sent straight away, as before.</p>
        )}
        {data.spike && (
          <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
            Busy hour: replies are being queued.{data.settings?.spike_public_reply ? " Public replies use your “check your DM” text for now." : ""}
          </p>
        )}
      </div>

      <ul className="grid gap-3 sm:grid-cols-2" aria-label="This hour's limit">
        {budget.map((b) => {
          const pct = b.cap > 0 ? Math.min(100, Math.round((b.used / b.cap) * 100)) : 0
          const bar = pct >= 100 ? "bg-rose-500" : pct >= 80 ? "bg-amber-500" : "bg-primary"
          return (
            <li key={b.channel} className="min-w-0 rounded-xl border border-slate-200 p-3">
              <div className="flex items-baseline justify-between gap-2">
                <p className="text-[13px] font-semibold text-slate-800">{CHANNEL_NAME[b.channel] ?? b.channel}</p>
                <p className="text-[11.5px] text-slate-500 tabular-nums">{b.queued} waiting</p>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuemin={0} aria-valuemax={b.cap} aria-valuenow={b.used} aria-label={`${CHANNEL_NAME[b.channel] ?? b.channel} private replies this hour`}>
                <div className={`h-full rounded-full ${bar}`} style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-1.5 text-[12px] text-slate-600 tabular-nums">{b.used} of {b.cap} this hour, resets {clock(b.resets_at, tz)}</p>
            </li>
          )
        })}
      </ul>

      <div className="space-y-2">
        <h3 className="text-[14px] font-semibold text-slate-800">Waiting <span className="font-normal text-slate-500 tabular-nums">({queued.length})</span></h3>
        {queued.length === 0 ? (
          <EmptyState icon={<Inbox />} title="Nothing waiting" description="Automatic private replies are going out straight away." className="rounded-xl border border-dashed border-slate-200" />
        ) : (
          <ul className="space-y-2">
            {queued.map((q) => {
              const p = PRIORITY_LABEL[q.priority] ?? PRIORITY_LABEL[2]
              const busy = busyId === q.id
              return (
                <li key={q.id} className="min-w-0 rounded-xl border border-slate-200 p-3">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="min-w-0 max-w-full truncate text-[13px] font-semibold text-slate-800">{q.from_name ?? "Someone"}</p>
                    <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${p.cls}`}>{p.text}</span>
                    <span className="text-[11px] text-slate-500">{CHANNEL_NAME[q.channel] ?? q.channel} · {ago(q.created_at)}</span>
                  </div>
                  {q.comment_preview && <p className="mt-1 break-words text-[12.5px] text-slate-700">“{q.comment_preview}”</p>}
                  <p className="mt-1 break-words text-[12px] text-slate-500">Reply: {q.reply_preview}</p>
                  {q.last_error && <p className="mt-1 break-words text-[11.5px] text-rose-700">Last try: {q.last_error}</p>}
                  {canAct && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={busyId !== null} aria-busy={busy} onClick={() => void act(q, "send_now")}>
                        <Send aria-hidden="true" /> {busy ? "Working…" : "Send now"}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busyId !== null} onClick={() => setConfirmCancel(q)}>
                        <X aria-hidden="true" /> Cancel
                      </Button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {recent.length > 0 && (
        <details className="rounded-xl border border-slate-200 p-3">
          <summary className="cursor-pointer text-[13px] font-semibold text-slate-800">Recently sent or not sent ({recent.length})</summary>
          <ul className="mt-2 space-y-1.5">
            {recent.map((r) => {
              const s = STATUS_LABEL[r.status] ?? { text: r.status, cls: "bg-slate-100 text-slate-700" }
              return (
                <li key={r.id} className="min-w-0 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[12px]">
                  <p className="flex flex-wrap items-center gap-x-1.5 text-slate-700">
                    <span className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold ${s.cls}`}>{s.text}</span>
                    <span className="min-w-0 max-w-full truncate font-semibold">{r.from_name ?? "Someone"}</span>
                    <span className="text-slate-500">{CHANNEL_NAME[r.channel] ?? r.channel} · {ago(r.sent_at ?? r.created_at)}</span>
                  </p>
                  {r.last_error && r.status === "failed" && <p className="mt-0.5 break-words text-rose-700">{r.last_error}</p>}
                </li>
              )
            })}
          </ul>
        </details>
      )}

      {canEditSettings && (
        <form onSubmit={saveSettings} className="space-y-3 rounded-xl border border-slate-200 p-3" noValidate>
          <h3 className="text-[14px] font-semibold text-slate-800">Queue settings</h3>
          <div className="space-y-1">
            <Label htmlFor="cq-cap" className="text-[12.5px]">Private replies per hour, per account</Label>
            <Input id="cq-cap" name="hourly_cap" type="number" inputMode="numeric" min={50} max={750} step={1} value={cap}
              onChange={(e) => { settingsTouched.current = true; setCap(e.target.value) }} className="max-w-[10rem]" aria-describedby="cq-cap-help" />
            <p id="cq-cap-help" className="text-[11.5px] text-slate-500">50 to 750. 700 leaves a safety margin under Meta&apos;s limit.</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="cq-spike" className="text-[12.5px]">Public reply during a busy hour (optional)</Label>
            <Textarea id="cq-spike" name="spike_public_reply" autoComplete="off" rows={2} maxLength={300} value={spikeText} placeholder="Check your DM 📩"
              onChange={(e) => { settingsTouched.current = true; setSpikeText(e.target.value) }} aria-describedby="cq-spike-help" />
            <p id="cq-spike-help" className="text-[11.5px] text-slate-500">Used instead of the rule&apos;s public reply only while replies are queuing. Leave empty to keep the normal reply. {spikeText.trim().length}/300</p>
          </div>
          {settingsError && <p role="alert" className="text-[12px] text-rose-700">{settingsError}</p>}
          <Button type="submit" size="sm" disabled={saving} aria-busy={saving}>{saving ? "Saving…" : "Save settings"}</Button>
        </form>
      )}

      <ConfirmDialog
        open={confirmCancel !== null}
        title="Cancel this private reply?"
        description={`${confirmCancel?.from_name ?? "This person"} will not get the automatic message. You can still reply from Comments.`}
        confirmLabel="Cancel reply"
        cancelLabel="Keep it"
        onCancel={() => setConfirmCancel(null)}
        onConfirm={() => {
          const item = confirmCancel
          setConfirmCancel(null)
          if (item) void act(item, "cancel")
        }}
      />
    </section>
  )
}

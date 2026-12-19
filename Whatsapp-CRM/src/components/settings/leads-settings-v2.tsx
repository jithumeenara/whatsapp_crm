"use client"

import { useState, useEffect, useRef } from "react"
import { toast } from "sonner"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { Zap, BarChart3, PhoneOff, Phone, Plus, X, GripVertical, XCircle, Smile, Globe, Clock, MapPin } from "lucide-react"
import { AiLeadSettings, type AiLeadValues } from "./ai-lead-settings"
import { ServiceCategoriesPanel } from "./service-categories-panel"
import { OutOfScopePanel } from "./out-of-scope-panel"
import { JudgementModePanel } from "./judgement-mode-panel"
import Link from "next/link"
import { OfferSettingsPanel } from "./offer-settings-panel"
import { DEFAULT_SIGNALS, sanitizeSignals } from "@/lib/leads/ai-signals"

export type ListItem = { icon: string; label: string }

const EMOJI_GRID = [
  // Priority / scores
  "🔥","⭐","💎","🎯","🏆","🥇","🥈","🥉","👑","💯","🌟","✨",
  // Positive / negative
  "👍","👎","✅","❌","⚠️","🚫","💚","❤️","🖤","🤍",
  // Time / status
  "⏰","🔄","📅","📌","🆕","🔔","⏳","🕐","📍","🔁",
  // Communication
  "💬","📞","📱","📧","🗣️","📢","🤝","💌","📨","📩",
  // Business / money
  "💰","💳","🏢","🏦","📊","📈","📉","💼","🤑","🎰",
  // People
  "👤","👥","🧑‍💼","👨‍💻","🙋","🙅","🙆","🤔","😊","😐",
  // Objects / tools
  "📋","📝","📁","🗂️","🔍","🔎","🗃️","🖊️","🗒️","📎",
  // Misc / CRM
  "🎉","🚀","💡","🏷️","🔑","🎁","🌐","⭕","🔵","🟢",
]

function isImgUrl(s: string) {
  return s.startsWith("data:") || s.startsWith("http") || s.startsWith("/")
}

function IconPreview({ value, size = "h-5 w-5" }: { value: string; size?: string }) {
  if (!value) return <Smile className="h-4 w-4 text-slate-400" />
  if (isImgUrl(value)) return <img src={value} alt="" className={`${size} object-contain rounded`} />
  return <span className="text-[16px] leading-none">{value}</span>
}

function EmojiPicker({ value, onChange }: { value: string; onChange: (e: string) => void }) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<"emoji" | "image">("emoji")
  const ref = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", handler)
    return () => document.removeEventListener("mousedown", handler)
  }, [open])

  function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ""
    if (!["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(file.type)) {
      toast.error("Choose a PNG, JPEG, WebP or SVG image.")
      return
    }
    // The server refuses icon images over about 70 KB (api/leads/settings).
    if (file.size > 70 * 1024) {
      toast.error("This image is too big. Choose an image under 70 KB.")
      return
    }
    const reader = new FileReader()
    reader.onload = (ev) => {
      const result = ev.target?.result as string
      if (result) { onChange(result); setOpen(false) }
    }
    reader.onerror = () => toast.error("Could not read this image. Try another one.")
    reader.readAsDataURL(file)
  }

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title="Pick icon"
        className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 transition-colors overflow-hidden"
       aria-label="Pick icon">
        <IconPreview value={value} />
      </button>

      {open && (
        <div className="absolute left-0 bottom-full mb-1 z-[200] rounded-xl border border-slate-200 bg-white shadow-2xl w-[240px]">
          {/* Tabs */}
          <div className="flex border-b border-slate-100">
            <button
              type="button"
              onClick={() => setTab("emoji")}
              className={`flex-1 py-1.5 text-[11px] font-semibold rounded-tl-xl transition-colors ${tab === "emoji" ? "bg-indigo-50 text-indigo-700" : "text-slate-500 hover:bg-slate-50"}`}
            >
              Emoji
            </button>
            <button
              type="button"
              onClick={() => setTab("image")}
              className={`flex-1 py-1.5 text-[11px] font-semibold rounded-tr-xl transition-colors ${tab === "image" ? "bg-indigo-50 text-indigo-700" : "text-slate-500 hover:bg-slate-50"}`}
            >
              Image
            </button>
          </div>

          {tab === "emoji" ? (
            <div className="p-2">
              <div className="grid grid-cols-10 gap-0.5">
                {EMOJI_GRID.map((e) => (
                  <button
                    key={e}
                    type="button"
                    onClick={() => { onChange(e); setOpen(false) }}
                    className="flex h-6 w-6 items-center justify-center rounded text-[15px] hover:bg-indigo-50 transition-colors"
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="p-3 flex flex-col items-center gap-3">
              {value && isImgUrl(value) && (
                <img src={value} alt="Current icon" className="h-12 w-12 object-contain rounded-lg border border-slate-100" />
              )}
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="w-full rounded-lg border-2 border-dashed border-indigo-200 py-3 text-[12px] font-medium text-indigo-600 hover:bg-indigo-50 transition-colors"
              >
                Browse PNG / SVG
              </button>
              <p className="text-[10px] text-slate-400 text-center">PNG, SVG, JPEG accepted. Shown at 16×16px.</p>
              <input autoComplete="off" ref={fileRef} type="file" accept="image/png,image/svg+xml,image/jpeg,image/webp" className="hidden" onChange={handleFile} />
            </div>
          )}

          {value && (
            <div className="border-t border-slate-100 p-1">
              <button
                type="button"
                onClick={() => { onChange(""); setOpen(false) }}
                className="w-full rounded-lg py-1 text-[11px] text-slate-400 hover:text-rose-500 hover:bg-rose-50 transition-colors"
              >
                Clear icon
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function EditableItemList({
  label,
  sectionIcon,
  accent,
  items,
  addLabel,
  onChange,
  max = 50,
}: {
  label: string
  sectionIcon: React.ReactNode
  accent: "rose" | "emerald" | "indigo"
  items: ListItem[]
  addLabel: string
  onChange: (items: ListItem[]) => void
  /** The server keeps at most this many (api/leads/settings). */
  max?: number
}) {
  const colors = {
    rose: {
      header: "text-rose-700", headerBg: "bg-rose-50 border-rose-100",
      badge: "bg-rose-100 text-rose-700",
      input: "border-rose-200 focus:border-rose-400 focus:ring-rose-100",
      add: "text-rose-700 hover:text-rose-800 hover:bg-rose-50",
      remove: "text-rose-300 hover:text-rose-700 hover:bg-rose-100",
    },
    emerald: {
      header: "text-emerald-700", headerBg: "bg-emerald-50 border-emerald-100",
      badge: "bg-emerald-100 text-emerald-700",
      input: "border-emerald-200 focus:border-emerald-400 focus:ring-emerald-100",
      add: "text-emerald-700 hover:text-emerald-800 hover:bg-emerald-50",
      remove: "text-emerald-300 hover:text-emerald-700 hover:bg-emerald-100",
    },
    indigo: {
      header: "text-indigo-700", headerBg: "bg-indigo-50 border-indigo-100",
      badge: "bg-indigo-100 text-indigo-700",
      input: "border-indigo-200 focus:border-indigo-400 focus:ring-indigo-100",
      add: "text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50",
      remove: "text-indigo-300 hover:text-indigo-600 hover:bg-indigo-100",
    },
  }[accent]

  function updateIcon(idx: number, icon: string) {
    const next = items.map((it, i) => i === idx ? { ...it, icon } : it)
    onChange(next)
  }

  function updateLabel(idx: number, lbl: string) {
    const next = items.map((it, i) => i === idx ? { ...it, label: lbl } : it)
    onChange(next)
  }

  function remove(idx: number) {
    onChange(items.filter((_, i) => i !== idx))
  }

  return (
    <div className="rounded-2xl border border-slate-100 shadow-sm overflow-hidden">
      <div className={`flex items-center gap-2 px-4 py-3 border-b rounded-t-xl ${colors.headerBg}`}>
        <span className={colors.header}>{sectionIcon}</span>
        <span className={`text-[13px] font-semibold ${colors.header}`}>{label}</span>
        <span className={`ml-auto rounded-full px-2 py-0.5 text-[11px] font-medium ${colors.badge}`}>
          {items.length}
        </span>
      </div>
      <div className="bg-white p-3 space-y-2 rounded-b-xl">
        {items.map((item, i) => (
          <div key={i} className="flex items-center gap-2 group">
            <GripVertical className="h-3.5 w-3.5 text-slate-300 shrink-0" />
            <EmojiPicker value={item.icon} onChange={(e) => updateIcon(i, e)} />
            <input autoComplete="off"
              value={item.label}
              onChange={(e) => updateLabel(i, e.target.value)}
              placeholder="Label…"
              maxLength={60}
              aria-label={`${label} item ${i + 1}`}
              className={`flex-1 rounded-lg border px-3 py-1.5 text-[13px] text-slate-800 outline-none focus:ring-2 transition-colors ${colors.input}`}
            />
            <button
              type="button"
              onClick={() => remove(i)}
              className={`h-6 w-6 flex items-center justify-center rounded-md transition-colors ${colors.remove}`}
              title="Remove"
             aria-label="Remove">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {items.length < max ? (
          <button
            type="button"
            onClick={() => onChange([...items, { icon: "", label: "" }])}
            className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors w-full ${colors.add}`}
          >
            <Plus className="h-3.5 w-3.5" /> {addLabel}
          </button>
        ) : (
          <p className="px-3 py-1.5 text-[11.5px] text-slate-500">You have reached the limit of {max}.</p>
        )}
      </div>
    </div>
  )
}

// Normalise raw JSON (old string[] or new {icon,label}[]) to ListItem[]
function normalise(raw: unknown, defaults: ListItem[]): ListItem[] {
  if (!Array.isArray(raw)) return defaults
  return raw.map((v) => {
    if (typeof v === "string") return { icon: "", label: v }
    if (v && typeof v === "object" && "label" in v) {
      return { icon: (v as { icon?: string }).icon ?? "", label: String((v as { label: unknown }).label) }
    }
    return { icon: "", label: String(v) }
  })
}

const DEF_SCORE_OPTIONS: ListItem[]  = [
  { icon: "🔥", label: "Hot" },
  { icon: "🌡️", label: "Warm" },
  { icon: "❄️", label: "Cold" },
]
const DEF_NOT_CONNECTED: ListItem[] = [
  { icon: "📵", label: "Out of Coverage" },
  { icon: "📳", label: "Busy" },
  { icon: "🔇", label: "Switched Off" },
  { icon: "❌", label: "Invalid Number" },
]
const DEF_CONNECTED: ListItem[] = [
  { icon: "🏢", label: "Visited" },
  { icon: "📅", label: "Appointment Fixed" },
  { icon: "🔄", label: "Follow-up" },
]
const DEF_CLOSE_REASONS: ListItem[] = [
  { icon: "🎉", label: "Converted / Enrolled" },
  { icon: "👎", label: "Not Interested" },
  { icon: "💰", label: "Budget Issue" },
  { icon: "❓", label: "Wrong Enquiry" },
  { icon: "📋", label: "Duplicate" },
  { icon: "📝", label: "Other" },
]
const DEF_LEAD_SOURCES: ListItem[] = [
  { icon: "", label: "WhatsApp" },
  { icon: "", label: "Instagram" },
  { icon: "🌐", label: "Website" },
  { icon: "📣", label: "Campaign" },
  { icon: "🔗", label: "Referral" },
  { icon: "👤", label: "Manual" },
  { icon: "📝", label: "Other" },
]

interface SettingsData {
  auto_lead_creation: boolean
  /** The corner pill listing enquiries nobody has picked up. On unless
   *  an account turns it off — the thing it announces is the one with a
   *  clock running on it. */
  new_lead_alert_enabled: boolean
  scoring_mode: string
  /** Hours a lead may sit untouched before the list marks it. See
   *  src/lib/leads/sla.ts. */
  sla_warn_hours: number
  sla_breach_hours: number
  score_options: ListItem[]
  call_not_connected_labels: ListItem[]
  call_connected_labels: ListItem[]
  close_enquiry_reasons: ListItem[]
  lead_sources: ListItem[]
  /** The business's own districts / areas; empty means free text on the lead. */
  districts: ListItem[]
}

/** The AI block's own fields, kept beside the rest so one Save writes
 *  the whole screen. */
type FullSettings = SettingsData & AiLeadValues

/** "36 hours" is a number; "1.5 days" is a length of time. Past a day
 *  people think in days. */
function describeHours(hours: number): string {
  if (hours < 24) return `${hours}h`
  const days = hours / 24
  return `${Number.isInteger(days) ? days : days.toFixed(1)} day${days === 1 ? "" : "s"}`
}

export function LeadsSettingsV2() {
  const [settings, setSettings] = useState<FullSettings>({
    auto_lead_creation: false,
    ai_lead_enabled: false,
    ai_lead_signals: DEFAULT_SIGNALS,
    ai_lead_rules: "",
    ai_lead_exclusions: "",
    ai_lead_threshold: "balanced",
    ai_lead_mode: "suggest",
    ai_judgement_mode: "off",
    new_lead_alert_enabled: true,
    offer_enabled: false,
    offer_seconds: 60,
    max_concurrent_chats: 3,
    ai_lead_min_messages: 2,
    ai_lead_recheck_hours: 6,
    scoring_mode: "score",
    sla_warn_hours: 24,
    sla_breach_hours: 72,
    score_options: DEF_SCORE_OPTIONS,
    call_not_connected_labels: DEF_NOT_CONNECTED,
    call_connected_labels: DEF_CONNECTED,
    close_enquiry_reasons: DEF_CLOSE_REASONS,
    lead_sources: DEF_LEAD_SOURCES,
    districts: [],
  })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    fetch("/api/leads/settings")
      .then((r) => r.json())
      .then((d) =>
        setSettings({
          auto_lead_creation: d.auto_lead_creation ?? false,
          ai_lead_enabled: d.ai_lead_enabled ?? false,
          ai_lead_signals: Array.isArray(d.ai_lead_signals)
            ? sanitizeSignals(d.ai_lead_signals)
            : DEFAULT_SIGNALS,
          ai_lead_rules: d.ai_lead_rules ?? "",
          ai_lead_exclusions: d.ai_lead_exclusions ?? "",
          ai_lead_threshold: d.ai_lead_threshold ?? "balanced",
          ai_lead_mode: d.ai_lead_mode ?? "suggest",
          ai_judgement_mode: d.ai_judgement_mode ?? "off",
          new_lead_alert_enabled: d.new_lead_alert_enabled !== false,
          offer_enabled: d.offer_enabled === true,
          offer_seconds: d.offer_seconds ?? 60,
          max_concurrent_chats: d.max_concurrent_chats ?? 3,
          ai_lead_min_messages: typeof d.ai_lead_min_messages === "number" ? d.ai_lead_min_messages : 2,
          ai_lead_recheck_hours: typeof d.ai_lead_recheck_hours === "number" ? d.ai_lead_recheck_hours : 6,
          scoring_mode: d.scoring_mode ?? "score",
          sla_warn_hours: typeof d.sla_warn_hours === "number" ? d.sla_warn_hours : 24,
          sla_breach_hours: typeof d.sla_breach_hours === "number" ? d.sla_breach_hours : 72,
          score_options: normalise(d.score_options, DEF_SCORE_OPTIONS),
          call_not_connected_labels: normalise(d.call_not_connected_labels, DEF_NOT_CONNECTED),
          call_connected_labels: normalise(d.call_connected_labels, DEF_CONNECTED),
          close_enquiry_reasons: normalise(d.close_enquiry_reasons, DEF_CLOSE_REASONS),
          lead_sources: normalise(d.lead_sources, DEF_LEAD_SOURCES),
          districts: normalise(d.districts, []),
        })
      )
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  async function handleSave() {
    setSaving(true)
    try {
      const res = await apiFetch("/api/leads/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      })
      // The lists as the server kept them (an icon it does not allow is
      // dropped there), so the screen shows what was really saved.
      const d = await res.json().catch(() => null)
      if (d) {
        setSettings((s) => ({
          ...s,
          score_options: normalise(d.score_options, s.score_options),
          call_not_connected_labels: normalise(d.call_not_connected_labels, s.call_not_connected_labels),
          call_connected_labels: normalise(d.call_connected_labels, s.call_connected_labels),
          close_enquiry_reasons: normalise(d.close_enquiry_reasons, s.close_enquiry_reasons),
          lead_sources: normalise(d.lead_sources, s.lead_sources),
          districts: normalise(d.districts, s.districts),
        }))
      }
      toast.success("Lead settings saved")
    } catch (err) {
      console.error("[leads-settings] save failed:", err)
      toast.error(errorText(err, "Failed to save settings"))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="h-5 w-36 rounded-lg bg-slate-100" />
        <div className="h-20 rounded-xl bg-slate-100" />
        <div className="h-20 rounded-xl bg-slate-100" />
        <div className="h-48 rounded-xl bg-slate-100" />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Auto Lead Creation */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm p-5">
        <div className="flex items-start gap-4">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#EEF0FF]">
            <Zap className="h-4 w-4 text-[#4A5CE8]" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-[14px] font-semibold text-slate-800">Auto Lead Creation</p>
            <p className="mt-0.5 text-[12px] text-slate-500">
              Automatically create a lead when a new customer sends their first WhatsApp message.
              It will appear in the New Leads pool for agents to claim. Every new number becomes a
              lead — the wrong numbers too.
            </p>
            {settings.ai_lead_enabled && settings.auto_lead_creation && (
              <p className="mt-2 rounded-lg bg-violet-50 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-violet-900">
                Working together with the assistant below: this catches everybody, and the
                assistant then reads each chat and marks the ones that were never an enquiry. They
                collect on the <strong>Not enquiries</strong> tab — nothing is deleted or hidden.
              </p>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.auto_lead_creation}
            aria-label="Auto Lead Creation"
            onClick={() => setSettings((s) => ({ ...s, auto_lead_creation: !s.auto_lead_creation }))}
            className={`relative shrink-0 mt-0.5 h-6 w-10 rounded-full transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-[#5B6CF9]/40 focus:ring-offset-2 ${
              settings.auto_lead_creation ? "bg-[#4A5CE8]" : "bg-slate-200"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform duration-200 ${
                settings.auto_lead_creation ? "translate-x-4" : "translate-x-0"
              }`}
            />
          </button>
        </div>
      </div>

      {/* ── The two lists the assistant judges against ──
          Kept next to each other and next to the lead rules, because
          they answer neighbouring questions: what this business
          handles, and what it does not. */}
      <ServiceCategoriesPanel />
      <OutOfScopePanel />

      {/* ── The Lead AI agent moved to Settings → AI Agents ── */}
      <p className="rounded-2xl border border-slate-200/80 bg-white px-4 py-3 text-[12.5px] text-slate-600">
        The Lead AI agent is now in{" "}
        <Link href="/settings?tab=ai-agents" className="font-medium text-indigo-600 underline underline-offset-2">Settings → AI Agents</Link>.
      </p>

      {/* ── Whether the assistant may act on what it works out ──
          Placed after the two lists it judges against, because its
          answers are only as good as those, and before the lead rules,
          because this is the switch somebody comes here to find. */}
      <JudgementModePanel
        value={settings.ai_judgement_mode ?? "off"}
        onChange={(mode) => setSettings((st) => ({ ...st, ai_judgement_mode: mode }))}
      />

      {/* ── The corner pill for an unclaimed enquiry ──
          Its own switch, and not folded into the offer settings above.
          The two are different promises: an offer interrupts one named
          person with a clock running, and this only says a lead is
          sitting there. An account may reasonably want the quiet one
          and not the loud one. */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-5">
        <div className="flex items-start gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={settings.new_lead_alert_enabled !== false}
            aria-label="Show waiting leads in the corner"
            onClick={() =>
              setSettings((st) => ({
                ...st,
                new_lead_alert_enabled: !(st.new_lead_alert_enabled !== false),
              }))
            }
            className={`relative mt-1 h-6 w-11 shrink-0 rounded-full transition-colors ${
              settings.new_lead_alert_enabled !== false ? "bg-[#4A5CE8]" : "bg-slate-200"
            }`}
          >
            <span
              className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${
                settings.new_lead_alert_enabled !== false ? "left-[22px]" : "left-0.5"
              }`}
            />
          </button>
          <div className="min-w-0">
            <p className="text-[14px] font-semibold text-slate-800">
              Show waiting leads in the corner
            </p>
            <p className="mt-1 text-[12.5px] leading-relaxed text-slate-500">
              A small pill on every screen listing enquiries nobody has picked up, with
              how long each has been waiting. It disappears on the Leads page — there the
              list itself is the answer — and clicking one opens it.
            </p>
          </div>
        </div>
      </div>

      {/* ── Who gets told, and how long they have ──
          After the judgement panel because an offer is only as good as
          what the judgement worked out — the subject it routes on and
          the urgency that decides whether anybody is interrupted at
          all. */}
      <OfferSettingsPanel
        values={settings}
        onChange={(patch) => setSettings((st) => ({ ...st, ...patch }))}
      />

      {/* ── What counts as a lead, and who decides ── */}
      <AiLeadSettings
        values={settings}
        onChange={(patch) => setSettings((st) => ({ ...st, ...patch }))}
      />

      {/* ── When a lead counts as neglected ──
          A colour on a row, not an alarm: nothing is reassigned,
          escalated or closed on a timer. Action on a schedule is how a
          lead somebody was deliberately holding gets taken off them at
          two in the morning. */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-50">
            <Clock className="h-4 w-4 text-rose-500" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-semibold text-slate-800">Going cold</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">
              An open lead nobody has touched for this long is marked in the list — amber first,
              then red — and the red ones collect on their own Overdue tab. Set either to 0 to
              turn that off.
            </p>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="text-[12px] font-medium text-slate-600">
                  Amber after{" "}
                  <span className="text-slate-400">
                    {settings.sla_warn_hours === 0 ? "off" : describeHours(settings.sla_warn_hours)}
                  </span>
                </span>
                <input
                  type="number"
                  min={0}
                  max={720}
                  value={settings.sla_warn_hours}
                  onChange={(e) =>
                    setSettings((st) => ({ ...st, sla_warn_hours: Math.max(0, Number(e.target.value) || 0) }))
                  }
                  className="mt-1.5 h-9 w-full rounded-xl border border-slate-200 px-3 text-[13px] tabular-nums outline-none focus:border-[#5B6CF9]"
                />
              </label>

              <label className="block">
                <span className="text-[12px] font-medium text-slate-600">
                  Red after{" "}
                  <span className="text-slate-400">
                    {settings.sla_breach_hours === 0 ? "off" : describeHours(settings.sla_breach_hours)}
                  </span>
                </span>
                <input
                  type="number"
                  min={0}
                  max={720}
                  value={settings.sla_breach_hours}
                  onChange={(e) =>
                    setSettings((st) => ({ ...st, sla_breach_hours: Math.max(0, Number(e.target.value) || 0) }))
                  }
                  className="mt-1.5 h-9 w-full rounded-xl border border-slate-200 px-3 text-[13px] tabular-nums outline-none focus:border-[#5B6CF9]"
                />
              </label>
            </div>

            {settings.sla_breach_hours > 0 && settings.sla_breach_hours < settings.sla_warn_hours && (
              <p className="mt-2 text-[11.5px] text-rose-700">
                Red has to come after amber, or the amber stage never shows.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Lead Score Options */}
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#EEF0FF]">
            <BarChart3 className="h-4 w-4 text-[#4A5CE8]" />
          </div>
          <div>
            <p className="text-[14px] font-semibold text-slate-800">Lead Score Options</p>
            <p className="text-[12px] text-slate-500">
              Define score levels agents assign to leads. Pick an icon and write a label for each.
            </p>
          </div>
        </div>
        <EditableItemList
          label="Score Levels"
          sectionIcon={<BarChart3 className="h-4 w-4" />}
          accent="indigo"
          items={settings.score_options}
          addLabel="Add score level"
          onChange={(items) => setSettings((s) => ({ ...s, score_options: items }))}
        />
      </div>

      {/* Call Outcomes */}
      <div className="space-y-3">
        <div>
          <p className="text-[14px] font-semibold text-slate-800">Call Outcomes</p>
          <p className="text-[12px] text-slate-500 mt-0.5">
            Customize the outcome labels agents see when logging call results.
          </p>
        </div>
        <EditableItemList
          label="Call Not Connected"
          sectionIcon={<PhoneOff className="h-4 w-4" />}
          accent="rose"
          items={settings.call_not_connected_labels}
          addLabel="Add outcome"
          onChange={(items) => setSettings((s) => ({ ...s, call_not_connected_labels: items }))}
        />
        <EditableItemList
          label="Call Connected"
          sectionIcon={<Phone className="h-4 w-4" />}
          accent="emerald"
          items={settings.call_connected_labels}
          addLabel="Add outcome"
          onChange={(items) => setSettings((s) => ({ ...s, call_connected_labels: items }))}
        />
      </div>

      {/* Close Enquiry Reasons */}
      <div className="space-y-3">
        <div>
          <p className="text-[14px] font-semibold text-slate-800">Close Enquiry Reasons</p>
          <p className="text-[12px] text-slate-500 mt-0.5">
            The dropdown agents must choose from when closing a lead.
          </p>
        </div>
        <EditableItemList
          label="Close Reasons"
          sectionIcon={<XCircle className="h-4 w-4" />}
          accent="rose"
          items={settings.close_enquiry_reasons}
          addLabel="Add reason"
          onChange={(items) => setSettings((s) => ({ ...s, close_enquiry_reasons: items }))}
        />
      </div>

      {/* Lead Sources */}
      <div className="space-y-3">
        <div>
          <p className="text-[14px] font-semibold text-slate-800">Lead Sources</p>
          <p className="text-[12px] text-slate-500 mt-0.5">
            The source options shown when creating or editing a lead. WhatsApp and Instagram get their real brand icons automatically.
          </p>
        </div>
        <EditableItemList
          label="Sources"
          sectionIcon={<Globe className="h-4 w-4" />}
          accent="indigo"
          items={settings.lead_sources}
          addLabel="Add source"
          onChange={(items) => setSettings((s) => ({ ...s, lead_sources: items }))}
        />
      </div>

      {/* Districts / areas */}
      <div className="space-y-3">
        <div>
          <p className="text-[14px] font-semibold text-slate-800">Districts / areas</p>
          <p className="text-[12px] text-slate-500 mt-0.5">
            The areas agents pick from on a lead, and filter the Leads list by. Leave the list empty to type the area freely.
          </p>
        </div>
        <EditableItemList
          label="Districts"
          sectionIcon={<MapPin className="h-4 w-4" />}
          accent="indigo"
          items={settings.districts}
          addLabel="Add district"
          max={200}
          onChange={(items) => setSettings((s) => ({ ...s, districts: items }))}
        />
      </div>

      {/* Save */}
      <div className="flex items-center gap-3 pt-2">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="h-9 rounded-lg bg-[#4A5CE8] px-5 text-[13px] font-semibold text-white hover:bg-[#3D4FD6] disabled:opacity-50 transition-colors"
        >
          {saving ? "Saving…" : "Save Settings"}
        </button>
        <button
          type="button"
          onClick={() =>
            setSettings((s) => ({
              ...s,
              score_options: DEF_SCORE_OPTIONS,
              call_not_connected_labels: DEF_NOT_CONNECTED,
              call_connected_labels: DEF_CONNECTED,
              close_enquiry_reasons: DEF_CLOSE_REASONS,
            }))
          }
          className="h-9 rounded-lg border border-slate-200 px-5 text-[13px] font-medium text-slate-600 hover:bg-slate-50 transition-colors"
        >
          Reset to defaults
        </button>
      </div>
    </div>
  )
}

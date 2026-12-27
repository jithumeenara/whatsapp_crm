"use client"

import { useEffect, useState, useCallback, useRef, useMemo, Suspense, useSyncExternalStore } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import Link from "next/link"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useConfirm } from "@/hooks/use-confirm"
import { MyTasksTab } from "@/components/leads/my-tasks-tab"
import {
  TrendingUp, Plus, Search, RefreshCw, Flame, Snowflake,
  Thermometer, MapPin, Phone, User,
  Filter, MoreHorizontal, Trash2, EyeOff, Eye,
  LayoutGrid, Table2, ChevronRight, Clock, Calendar,
  Sparkles, Bell, UserPlus, Globe, Megaphone, Share2, Bot,
  Loader2, Users,
} from "lucide-react"
import { toast } from "sonner"
import type { Lead } from "@/types"
import { outcomeOf, OUTCOME_CHIP, OUTCOME_LABEL } from "@/lib/leads/outcome"
import { useAuth } from "@/hooks/use-auth"
import { LeadAgentDrafts } from "@/components/leads/lead-agent-drafts"
import { useRealtime } from "@/hooks/use-realtime"
import { slaStateFor, describeUntouched, SLA_STYLES, DEFAULT_SLA, type SlaThresholds } from "@/lib/leads/sla"
import { DuplicateMergeDialog, DuplicatesButton } from "@/components/leads/duplicate-merge-dialog"
import { SavedViews } from "@/components/leads/saved-views"
import { ConversionFunnel } from "@/components/leads/conversion-funnel"
import { SuggestedLeads } from "@/components/leads/suggested-leads"
import { ToReview } from "@/components/leads/to-review"
import { decayScore, describeDecay } from "@/lib/leads/score-decay"
import { optionText } from "@/lib/leads/label-icon"
import { DuplicateLeadDialog, type DuplicateInfo } from "@/components/leads/duplicate-lead-dialog"
import { NewFollowUpDialog } from "@/components/leads/new-follow-up-dialog"
import { ContactPicker, type PickedContact } from "@/components/leads/contact-picker"
import { PersonChooser, personPayload, type PersonChoice } from "@/components/leads/person-chooser"
import { apiFetch, errorText } from "@/lib/api-fetch"
import { readableTextColor } from "@/lib/readable-color"
import { TelegramIcon } from "@/components/icons/brand-icons"
import { BulkBranchSelect, bulkBranchMessage } from "@/components/leads/bulk-branch-select"

// ---- types ----

interface FollowUp {
  id: string; status: string; due_at: string; note?: string | null
  lead?: { id: string; title: string } | null
  contact?: { id: string; name?: string | null; phone?: string | null } | null
  assignee?: { email: string; profile?: { full_name?: string | null } | null } | null
}
// ---- constants ----

/** Leads per page; "Show more" asks for the next page (the API allows up to 100). */
const PAGE_SIZE = 50

interface TabDef { key: string; label: string; color: string; icon?: React.ReactNode }

// "Mine" leads, because it is where the work is. A claimed lead used to
// leave New Pool the instant it was claimed and land nowhere anybody
// looked — see the GET handler in /api/leads for the whole story.
const TABS: TabDef[] = [
  { key: "mine",      label: "Mine",       color: "text-indigo-600" },
  { key: "new_pool",  label: "New pool",   color: "text-sky-700"    },
  { key: "follow_up", label: "Follow-up",  color: "text-orange-700" },
  { key: "overdue",   label: "Overdue",    color: "text-rose-700"   },
  { key: "all",       label: "All open",   color: "text-slate-600"  },
  { key: "closed",    label: "Closed",     color: "text-emerald-700"},
  // Open and closed together. "All Open" answers "what needs doing" and
  // is the right default; this answers "where is that person", which
  // otherwise means searching twice and getting an empty result the
  // first time. Each row says which it is — see StatusChip, where a
  // closed lead reads Won or Lost rather than just Closed.
  { key: "everything", label: "Everything", color: "text-slate-500"  },
  { key: "tasks",     label: "Tasks",      color: "text-violet-600" },
  { key: "funnel",    label: "Funnel",     color: "text-teal-700"   },
  // One tab, not two. "Suggested" held what the assistant thought were
  // leads and "Not enquiries" held what it thought were not — the same
  // question asked in two places, of which the second was the one
  // nobody formed a habit of checking.
  { key: "to_review", label: "To review",  color: "text-violet-600" },
  { key: "not_enquiry", label: "Flagged leads", color: "text-amber-700" },
]

const TAB_DOT: Record<string, string> = {
  mine: "bg-indigo-500",
  all: "bg-slate-400",
  new_pool: "bg-sky-500",
  follow_up: "bg-orange-500",
  overdue: "bg-rose-500",
  closed: "bg-emerald-500",
  tasks: "bg-violet-500",
  funnel: "bg-teal-500",
  to_review: "bg-violet-500",
  not_enquiry: "bg-amber-500",
}

const STATUS_CHIP: Record<string, string> = {
  new:                "bg-indigo-50 text-indigo-700 border-indigo-100",
  // Being worked, no outcome yet. Sky rather than indigo so it reads
  // as a step past New without competing with it.
  open:               "bg-sky-50 text-sky-700 border-sky-100",
  call_not_connected: "bg-rose-50 text-rose-700 border-rose-100",
  visited:            "bg-sky-50 text-sky-700 border-sky-100",
  appointment_fixed:  "bg-violet-50 text-violet-700 border-violet-100",
  follow_up:          "bg-orange-50 text-orange-700 border-orange-100",
  closed:             "bg-emerald-50 text-emerald-700 border-emerald-100",
}

const STATUS_LABEL: Record<string, string> = {
  new:"New", open:"Open", call_not_connected:"Not connected", visited:"Visited",
  appointment_fixed:"Appointment fixed", follow_up:"Follow-up", closed:"Closed",
}

function cn(...c: (string | boolean | undefined | null)[]) {
  return c.filter(Boolean).join(" ")
}

function initials(name: string | null | undefined, phone: string) {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean)
  if (words.length > 0) return words.map((w) => w[0]).join("").toUpperCase().slice(0, 2)
  return phone.slice(-2) || "?"
}

/** First letter of a name, or "?" — an empty name ("") must not crash a tile. */
function firstLetter(value: string | null | undefined) {
  const t = (value ?? "").trim()
  return t ? t[0].toUpperCase() : "?"
}

/** A person's name as the list shows it: name, else email, else "Agent". */
function personName(p: { email?: string | null; profile?: { full_name?: string | null } | null } | null | undefined) {
  return p?.profile?.full_name?.trim() || p?.email?.trim() || "Agent"
}

function relTime(iso: string) {
  const diff = Date.now() - new Date(iso).getTime()
  const m = Math.floor(diff / 60000)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function fmtDate(iso: string) {
  const d = new Date(iso)
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

function isPast(iso: string) { return new Date(iso) < new Date() }

/**
 * "Probably not a real enquiry."
 *
 * Deliberately quiet — an amber chip, not a red banner, and it never
 * moves or hides the row. The assistant is guessing from a chat it read
 * once; the agent has the phone. Getting this wrong must cost a glance,
 * not a lost customer.
 *
 * The reason travels with it, because a verdict nobody can check is a
 * verdict nobody should act on.
 */
/**
 * The status, and for a closed lead how it ended.
 *
 * "Closed" was the same word for a customer who signed up and one who
 * went elsewhere — the single most useful fact about a finished lead,
 * and the list did not carry it. The close dialog has always asked and
 * always recorded the answer; only the chip never said it.
 *
 * Derived rather than stored, so every lead closed before today shows
 * its real outcome too. See src/lib/leads/outcome.ts.
 */
function StatusChip({ lead }: { lead: Lead }) {
  const outcome = outcomeOf(lead)
  const className = outcome
    ? OUTCOME_CHIP[outcome]
    : STATUS_CHIP[lead.status] ?? "bg-slate-50 text-slate-600 border-slate-100"
  const label = outcome ? OUTCOME_LABEL[outcome] : STATUS_LABEL[lead.status] ?? lead.status
  return (
    <span
      className={cn("rounded-full border px-2.5 py-1 text-[11px] font-bold", className)}
      title={outcome === "lost" && lead.lost_reason ? lead.lost_reason : undefined}
    >
      {label}
    </span>
  )
}

/** The contact came back after an earlier lead closed (returning enquiry). */
function ReturningChip({ lead }: { lead: Lead }) {
  const r = lead.returning
  if (!r) return null
  const was = OUTCOME_LABEL[r.outcome] ?? r.outcome
  return (
    <span
      title={`This contact had an earlier lead: ${was}, ${fmtDate(r.closed_at)}`}
      className="inline-flex shrink-0 items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-800"
    >
      Returning · was {was}
    </span>
  )
}

/** Lead AI step 7b: the lead may be fake; the reasons are in the title and on the lead page. */
function MayBeFakeChip({ lead }: { lead: Lead }) {
  const reasons = lead.may_be_fake
  if (!Array.isArray(reasons) || reasons.length === 0) return null
  return (
    <span
      title={reasons.join(" ")}
      className="inline-flex shrink-0 items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10.5px] font-medium text-amber-800"
    >
      May be fake<span className="sr-only">: {reasons.join(" ")}</span>
    </span>
  )
}

function NotAnEnquiryChip({ lead }: { lead: Lead }) {
  if (lead.ai_verdict !== "not_enquiry") return null
  return (
    <span
      title={lead.ai_reason ?? "The assistant did not see an enquiry in this conversation."}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10.5px] font-medium text-amber-800"
    >
      <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
      Probably not an enquiry
    </span>
  )
}

interface TagItem { id: string; name: string; color: string }
/** What /api/tags and /api/leads/settings send; every field may be missing. */
interface TagsReply { tags?: TagItem[] }
interface SettingsReply {
  scoring_mode?: string
  ai_lead_enabled?: boolean
  sla_warn_hours?: number
  sla_breach_hours?: number
  score_options?: unknown[]
  lead_sources?: unknown[]
  districts?: unknown[]
}

// ---- score badge ----

/**
 * The score as it stands today, rather than as somebody left it.
 *
 * A lead marked Hot three weeks ago is not Hot, and a badge that says
 * so forever fills the Hot filter with leads that *were* hot until
 * nobody opens it any more. See src/lib/leads/score-decay.ts — nothing
 * is written back, so what a person set is never lost and this can be
 * changed or turned off with no repair.
 *
 * The icon comes from the level's position on the account's own ladder
 * rather than from the words "hot" and "cold", so an account that
 * renamed its levels still gets a flame at the top and a snowflake at
 * the bottom.
 */
function ScoreBadge({ lead, ladder }: { lead: Lead; ladder: string[] }) {
  const decayed = decayScore({
    score: lead.score,
    lastCustomerAt: lead.last_customer_at ?? null,
    ladder,
  })
  const label = decayed.effective
  const note = describeDecay(decayed)

  const i = ladder.findIndex((l) => l.toLowerCase() === label.trim().toLowerCase())
  const last = ladder.length - 1
  const { Icon, tone } =
    i === 0 && ladder.length >= 2
      ? { Icon: Flame, tone: "text-rose-500" }
      : i === last && ladder.length >= 2
        ? { Icon: Snowflake, tone: "text-sky-500" }
        : { Icon: Thermometer, tone: "text-amber-500" }

  return (
    <span
      title={note ?? undefined}
      className={`inline-flex items-center gap-0.5 text-[11px] font-semibold ${tone}`}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {label}
      {/* A score that changed on its own with no explanation is the kind
          of thing people file a bug about. The dot says there is a
          reason; the tooltip carries it. */}
      {note && <span className="ml-0.5 text-slate-300" aria-hidden>·</span>}
    </span>
  )
}

/** The Lead AI 0-100 score (step 2), shown only when the list sent one. */
function PointsChip({ lead }: { lead: Lead }) {
  const p = lead.score_points
  if (typeof p !== "number") return null
  const tone = p >= 70 ? "bg-rose-50 text-rose-700" : p >= 40 ? "bg-amber-50 text-amber-800" : "bg-slate-100 text-slate-600"
  return (
    <span className={"rounded px-1.5 py-px text-[11px] font-semibold tabular-nums " + tone} title="Lead AI score out of 100. Open the lead to see why.">
      {p}
      <span className="sr-only"> out of 100</span>
    </span>
  )
}

// ---- source badge ----

function WhatsAppIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
    </svg>
  )
}

function InstagramIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z"/>
    </svg>
  )
}

// Platform overrides — these always get their real brand SVG regardless of settings icon field
const PLATFORM_OVERRIDES: Record<string, { icon: React.ReactNode; bg: string; text: string }> = {
  whatsapp: { icon: <WhatsAppIcon className="h-3 w-3" />, bg: "bg-emerald-50", text: "text-emerald-700" },
  chatbot:  { icon: <Bot className="h-3 w-3" />,          bg: "bg-emerald-50", text: "text-emerald-700" },
  instagram:{ icon: <InstagramIcon className="h-3 w-3" />, bg: "bg-pink-50",   text: "text-pink-700"   },
  telegram: { icon: <TelegramIcon className="h-3 w-3" />,  bg: "bg-sky-50",    text: "text-sky-800"    },
  website:  { icon: <Globe className="h-3 w-3" />,         bg: "bg-blue-50",   text: "text-blue-700"   },
  campaign: { icon: <Megaphone className="h-3 w-3" />,     bg: "bg-violet-50", text: "text-violet-700" },
  referral: { icon: <Share2 className="h-3 w-3" />,        bg: "bg-amber-50",  text: "text-amber-700"  },
  manual:   { icon: <UserPlus className="h-3 w-3" />,      bg: "bg-slate-100", text: "text-slate-600"  },
}

function SourceBadge({ source, sources }: { source?: string | null; sources?: { icon: string; label: string }[] }) {
  const raw = (source ?? "manual").trim()
  const slug = raw.toLowerCase().replace(/[\s_-]+/g, "_")

  // Match against dynamic sources list (exact slug or label)
  const match = sources?.find(s =>
    s.label.toLowerCase().replace(/[\s_-]+/g, "_") === slug || s.label.toLowerCase() === raw.toLowerCase()
  )
  const label = match?.label ?? formatSourceLabel(raw)
  const labelSlug = label.toLowerCase().replace(/[\s_-]+/g, "_")

  // Exact platform override, then slug override, then keyword fallback for legacy values (e.g. "whatsapp_flow")
  const override =
    PLATFORM_OVERRIDES[labelSlug] ??
    PLATFORM_OVERRIDES[slug] ??
    (slug.includes("whatsapp") ? PLATFORM_OVERRIDES.whatsapp :
     slug.includes("instagram") ? PLATFORM_OVERRIDES.instagram :
     slug.includes("telegram")  ? PLATFORM_OVERRIDES.telegram :
     slug.includes("website")   ? PLATFORM_OVERRIDES.website :
     slug.includes("campaign")  ? PLATFORM_OVERRIDES.campaign :
     slug.includes("referral")  ? PLATFORM_OVERRIDES.referral :
     null)

  const customIcon = match?.icon
    ? (match.icon.startsWith("data:") || match.icon.startsWith("http") || match.icon.startsWith("/"))
      ? <img src={match.icon} alt="" width={12} height={12} loading="lazy" className="h-3 w-3 object-contain rounded-sm" />
      : <span className="text-[11px] leading-none">{match.icon}</span>
    : null
  const icon = override?.icon ?? customIcon ?? <UserPlus className="h-3 w-3" />
  const bg   = override?.bg   ?? "bg-slate-100"
  const text = override?.text ?? "text-slate-600"

  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${bg} ${text}`}>
      {icon}{label}
    </span>
  )
}

function formatSourceLabel(raw: string) {
  return raw.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
}

// ---- create lead dialog ----

function CreateLeadDialog({
  open, onClose, onSaved, scoringMode, scoreOptions, sourceOptions, districts,
}: { open: boolean; onClose: () => void; onSaved: () => void; scoringMode: string; scoreOptions: { icon: string; label: string }[]; sourceOptions: { icon: string; label: string }[]; districts: string[] }) {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [duplicateInfo, setDuplicateInfo] = useState<DuplicateInfo | null>(null)
  const [pendingForm, setPendingForm] = useState<Record<string, string> | null>(null)

  // Who the lead is for: a contact on record, or a new one to add.
  const [picked, setPicked] = useState<PickedContact>(null)
  // Which person on that number (several people can share one number).
  const [person, setPerson] = useState<PersonChoice>({ kind: "owner" })
  const [focusPerson, setFocusPerson] = useState(false)

  const [form, setForm] = useState({
    title: "", source: sourceOptions.find(s => s.label.toLowerCase() === "manual")?.label ?? sourceOptions[0]?.label ?? "manual",
    status: "new", score: (scoreOptions[1] ?? scoreOptions[0])?.label ?? "",
    lead_quality: "", district: "", place: "", notes: "",
    gender: "", age: "", address: "",
  })

  function resetAll() {
    setForm({ title: "", source: sourceOptions.find(s => s.label.toLowerCase() === "manual")?.label ?? sourceOptions[0]?.label ?? "manual", status: "new", score: (scoreOptions[1] ?? scoreOptions[0])?.label ?? "", lead_quality: "", district: "", place: "", notes: "", gender: "", age: "", address: "" })
    setPicked(null)
    setPerson({ kind: "owner" }); setFocusPerson(false)
    setDuplicateInfo(null); setPendingForm(null)
  }

  async function doCreate(formData: Record<string, string>, target: PickedContact | string | null, force = false) {
    setSaving(true)
    try {
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...formData,
          ...(typeof target === "string"
            ? { contact_id: target }
            : target?.kind === "existing"
              ? { contact_id: target.contact.id }
              : target?.kind === "new"
                ? { new_contact: target.contact }
                : {}),
          ...personPayload(person),
          force_create: force,
        }),
      })
      if (res.status === 409) {
        const data = await res.json()
        if (data.duplicate) {
          // A new contact was saved before the duplicate was found, so
          // "create anyway" goes to that contact rather than a second one.
          setPendingForm({ ...formData, contact_id: (data as DuplicateInfo).contact?.id ?? "" })
          setDuplicateInfo(data as DuplicateInfo)
          return
        }
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(data?.error || "Failed to create lead")
      }
      const saved = await res.json().catch(() => null) as { details_saved?: boolean } | null
      if (saved?.details_saved === false) toast.warning("Lead created, but gender, age and address were not saved on the contact. Add them from the contact page.")
      else toast.success("Lead created")
      onSaved(); onClose(); resetAll()
    } catch (err) {
      console.error("[new lead] create failed:", err)
      toast.error(err instanceof Error && err.message ? err.message : "Failed to create lead")
    } finally {
      setSaving(false)
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!form.title.trim()) return
    if (picked?.kind === "new" && !picked.contact.phone.trim()) {
      toast.error("Enter the new contact's phone number, or search for an existing contact.")
      return
    }
    if (person.kind === "new" && !person.name.trim()) {
      toast.error("Enter the name of the person this lead is for.")
      return
    }
    await doCreate(form, picked)
  }

  // Duplicate dialog actions
  function handleOpenContact() {
    if (duplicateInfo?.contact?.id) {
      router.push(`/contacts/${duplicateInfo.contact.id}`)
      onClose(); resetAll()
    }
  }
  function handleContinueActive() {
    if (duplicateInfo?.activeLead?.id) {
      router.push(`/leads/${duplicateInfo.activeLead.id}`)
      onClose(); resetAll()
    }
  }
  // "It's another person on this number": back to the form, adding a person.
  function handleAnotherPerson() {
    const c = duplicateInfo?.contact
    if (!c?.id) return
    setPicked({ kind: "existing", contact: { id: c.id, name: c.name ?? null, phone: c.phone ?? null } })
    setPerson({ kind: "new", name: "", relation: "" })
    setFocusPerson(true)
    setDuplicateInfo(null); setPendingForm(null)
  }
  async function handleCreateAnyway() {
    if (!pendingForm) return
    await doCreate(pendingForm, pendingForm.contact_id || null, true)
    setDuplicateInfo(null)
  }

  function closeAll() {
    if (saving) return
    onClose(); resetAll()
  }

  return (
    <>
      {duplicateInfo && (
        <DuplicateLeadDialog
          info={duplicateInfo}
          creating={saving}
          onOpenContact={handleOpenContact}
          onContinueActiveLead={handleContinueActive}
          onCreateAnyway={handleCreateAnyway}
          onAnotherPerson={handleAnotherPerson}
          onCancel={() => { setDuplicateInfo(null); setPendingForm(null) }}
        />
      )}
      <Dialog open={open} onOpenChange={(o) => { if (!o) closeAll() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto overscroll-contain bg-white sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-semibold text-slate-900">New lead</DialogTitle>
          <DialogDescription className="text-[12px] text-slate-500">Who it is for, and what they need.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-4">

          <ContactPicker value={picked} onChange={(p) => { setPicked(p); setPerson({ kind: "owner" }); setFocusPerson(false) }} idPrefix="lead" />

          {picked && (
            <PersonChooser
              contactId={picked.kind === "existing" ? picked.contact.id : null}
              ownerName={picked.contact.name ?? null}
              value={person}
              onChange={setPerson}
              autoFocusName={focusPerson}
            />
          )}

          {picked && (
            <div role="group" aria-labelledby="lead-person-heading" className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
              <p id="lead-person-heading" className="text-[12px] font-medium text-slate-600">
                About the person <span className="font-normal text-slate-400">— {person.kind === "owner" ? "saved on the contact" : "saved on this person"}</span>
              </p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="lead-gender" className="block text-[12px] font-medium text-slate-600 mb-1.5">Gender</label>
                  <select id="lead-gender"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                    value={form.gender}
                    onChange={(e) => setForm((f) => ({ ...f, gender: e.target.value }))}
                  >
                    <option value="">— select —</option>
                    <option value="male">Male</option>
                    <option value="female">Female</option>
                    <option value="trans">Trans</option>
                    <option value="prefer_not_to_say">Prefer not to say</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="lead-age" className="block text-[12px] font-medium text-slate-600 mb-1.5">Age</label>
                  <input id="lead-age" type="number" inputMode="numeric" min={0} max={120} step={1} autoComplete="off"
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-900 tabular-nums focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                    placeholder="e.g. 34"
                    value={form.age}
                    onChange={(e) => setForm((f) => ({ ...f, age: e.target.value }))}
                  />
                </div>
              </div>
              <div>
                <label htmlFor="lead-address" className="block text-[12px] font-medium text-slate-600 mb-1.5">Address</label>
                <textarea id="lead-address" rows={2} maxLength={500} autoComplete="street-address"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none resize-none"
                  placeholder="House, street, town, PIN"
                  value={form.address}
                  onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
                />
              </div>
            </div>
          )}

          {/* Title */}
          <div>
            <label htmlFor="lead-title" className="block text-[12px] font-medium text-slate-600 mb-1.5">Lead title <span className="text-rose-600" aria-hidden="true">*</span></label>
            <input id="lead-title" name="lead-title" autoComplete="off" maxLength={200}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
              placeholder="e.g. Building Project, Hospital Enquiry"
              value={form.title}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              required
            />
          </div>

          <div>
            <label htmlFor="lead-notes" className="block text-[12px] font-medium text-slate-600 mb-1.5">Description</label>
            <textarea id="lead-notes" name="lead-notes" autoComplete="off"
              rows={3} maxLength={2000}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none resize-none"
              placeholder="Purpose of the lead and what they need"
              value={form.notes}
              onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="lead-source" className="block text-[12px] font-medium text-slate-600 mb-1.5">Source</label>
              <select id="lead-source"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                value={form.source}
                onChange={(e) => setForm((f) => ({ ...f, source: e.target.value }))}
              >
                {sourceOptions.map((o) => <option key={o.label} value={o.label}>{optionText(o)}</option>)}
              </select>
            </div>
            {(scoringMode === "score" || scoringMode === "both") && (
              <div>
                <label htmlFor="lead-score" className="block text-[12px] font-medium text-slate-600 mb-1.5">Score</label>
                <select id="lead-score"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                  value={form.score}
                  onChange={(e) => setForm((f) => ({ ...f, score: e.target.value }))}
                >
                  {scoreOptions.map((o) => <option key={o.label} value={o.label}>{optionText(o)}</option>)}
                </select>
              </div>
            )}
          </div>

          {(scoringMode === "quality" || scoringMode === "both") && (
            <div>
              <label htmlFor="lead-quality" className="block text-[12px] font-medium text-slate-600 mb-1.5">Quality</label>
              <select id="lead-quality"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                value={form.lead_quality}
                onChange={(e) => setForm((f) => ({ ...f, lead_quality: e.target.value }))}
              >
                <option value="">— select —</option>
                <option value="qualified">Qualified</option>
                <option value="not_qualified">Not qualified</option>
                <option value="wrong_enquiry">Wrong enquiry</option>
              </select>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="lead-district" className="block text-[12px] font-medium text-slate-600 mb-1.5">District</label>
              {districts.length > 0 ? (
                <select id="lead-district"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                  value={form.district}
                  onChange={(e) => setForm((f) => ({ ...f, district: e.target.value }))}
                >
                  <option value="">Choose…</option>
                  {districts.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              ) : (
                <input id="lead-district" name="lead-district" autoComplete="off" maxLength={60}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                  placeholder="District or area"
                  value={form.district}
                  onChange={(e) => setForm((f) => ({ ...f, district: e.target.value }))}
                />
              )}
            </div>
            <div>
              <label htmlFor="lead-place" className="block text-[12px] font-medium text-slate-600 mb-1.5">Place</label>
              <input id="lead-place" name="lead-place" autoComplete="off" maxLength={120}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 outline-none"
                placeholder="Town / area"
                value={form.place}
                onChange={(e) => setForm((f) => ({ ...f, place: e.target.value }))}
              />
            </div>
          </div>


          <div className="flex gap-3 pt-1">
            <button type="button" onClick={closeAll} disabled={saving}
              className="flex-1 rounded-lg border border-slate-200 py-2 text-[13px] font-medium text-slate-600 hover:bg-slate-50 transition-colors disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={saving || !form.title.trim()}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary py-2 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50">
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {saving ? "Saving…" : "Create lead"}
            </button>
          </div>
        </form>
      </DialogContent>
      </Dialog>
    </>
  )
}

// ---- shared card menu ----

function LeadMenu({ lead, menuOpenId, onMenuToggle, onDelete, onHide, onAddToPipeline }: {
  lead: Lead; menuOpenId: string | null
  onMenuToggle: (id: string) => void
  onDelete: (id: string) => void
  onHide: (id: string, hidden: boolean) => void
  onAddToPipeline: (lead: Lead) => void
}) {
  const isMenuOpen = menuOpenId === lead.id
  const isHidden = (lead as unknown as Record<string, unknown>).is_hidden === true
  return (
    <div onClick={(e) => e.stopPropagation()}>
      {/* Always visible on touch screens and when focused; on a mouse it
          shows on hover, so a long list stays quiet. */}
      <button type="button" onClick={() => onMenuToggle(lead.id)} aria-haspopup="menu" aria-expanded={isMenuOpen}
        className={cn(
          "relative z-10 flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 transition-opacity focus-visible:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100",
          isMenuOpen && "opacity-100 [@media(hover:hover)]:opacity-100",
        )} aria-label={`More actions for ${lead.title}`}>
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </button>
      {isMenuOpen && (
        <div role="menu" aria-label={`Actions for ${lead.title}`} className="absolute right-0 top-full mt-1 z-30 w-52 rounded-xl border border-slate-200 bg-white shadow-xl py-1 ring-1 ring-black/5">
          <button type="button" role="menuitem"
            onClick={() => { onAddToPipeline(lead); onMenuToggle(lead.id) }}
            className="flex w-full items-center gap-2.5 px-4 py-2.5 text-[13px] text-indigo-700 hover:bg-indigo-50 transition-colors">
            <ChevronRight className="h-3.5 w-3.5 text-indigo-500" aria-hidden="true" /> Add to pipeline
          </button>
          <div className="mx-3 my-1 border-t border-slate-100" />
          <button type="button" role="menuitem"
            onClick={() => { onHide(lead.id, !isHidden); onMenuToggle(lead.id) }}
            className="flex w-full items-center gap-2.5 px-4 py-2.5 text-[13px] text-slate-700 hover:bg-slate-50 transition-colors">
            {isHidden
              ? <><Eye className="h-3.5 w-3.5 text-indigo-500" aria-hidden="true" /> Show to agents</>
              : <><EyeOff className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" /> Hide from agents</>}
          </button>
          <div className="mx-3 my-1 border-t border-slate-100" />
          <button type="button" role="menuitem"
            onClick={() => { onDelete(lead.id); onMenuToggle(lead.id) }}
            className="flex w-full items-center gap-2.5 px-4 py-2.5 text-[13px] text-rose-700 hover:bg-rose-50 transition-colors">
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Delete lead
          </button>
        </div>
      )}
    </div>
  )
}

// ---- tile card ----

const STATUS_BAR: Record<string, string> = {
  new:                "bg-indigo-500",
  call_not_connected: "bg-rose-500",
  visited:            "bg-sky-500",
  appointment_fixed:  "bg-violet-500",
  follow_up:          "bg-orange-500",
  closed:             "bg-emerald-500",
}

function LeadTile({
  lead, tab, scoringMode, scoreLadder, menuOpenId, sources, href, picking, onPick, onMenuToggle, onDelete, onHide, onAddToPipeline,
}: {
  lead: Lead; tab: string; scoringMode: string; scoreLadder: string[]; menuOpenId: string | null
  sources: { icon: string; label: string }[]
  href: string; picking: boolean
  onPick: (id: string) => void
  onMenuToggle: (id: string) => void
  onDelete: (id: string) => void
  onHide: (id: string, hidden: boolean) => void
  onAddToPipeline: (lead: Lead) => void
}) {
  // The person the lead is for; the number's owner shown beside it when different.
  const contactName = lead.person?.name ?? lead.contact?.name
  const viaOwner = lead.person && lead.contact?.name && lead.contact.name !== lead.person.name ? lead.contact.name : null
  const phone = lead.contact?.phone ?? ""
  const ini = initials(contactName, phone)
  const isHidden = (lead as unknown as Record<string, unknown>).is_hidden === true
  const isNew = lead.status === "new" && tab === "all"
  const isUnassigned = !lead.assignee
  const showPick = isUnassigned && (tab === "new_pool" || tab === "all" || tab === "follow_up")

  return (
    <div
      className={cn(
        "group relative rounded-2xl border shadow-[0_2px_8px_rgba(0,0,0,0.06)] hover:shadow-[0_8px_24px_rgba(99,102,241,0.12)] hover:border-indigo-200 focus-within:border-indigo-300 transition-[box-shadow,border-color] duration-200 overflow-hidden flex flex-col",
        isNew ? "bg-indigo-50/60 border-indigo-200" : "bg-white border-slate-100"
      )}>

      {/* Status colour bar */}
      <div className={cn("h-1 w-full shrink-0", STATUS_BAR[lead.status] ?? "bg-slate-300")} />

      {/* New badge strip */}
      {isNew && (
        <div className="flex items-center gap-1 bg-indigo-600 px-3 py-1">
          <Sparkles className="h-3 w-3 text-white/80" aria-hidden="true" />
          <span className="text-[10px] font-bold text-white uppercase tracking-wider">New lead</span>
        </div>
      )}

      <div className="p-5 flex flex-col gap-4 flex-1">
        {/* Top row: avatar + name + menu */}
        <div className="flex items-start gap-3">
          <div className={cn(
            "flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl text-[15px] font-black tracking-tight shadow-sm",
            isHidden ? "bg-slate-100 text-slate-400" : isNew ? "bg-indigo-600 text-white" : "bg-gradient-to-br from-indigo-500 to-indigo-600 text-white"
          )}>
            {ini}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* The whole tile opens the lead: this link stretches over it
                  (after:inset-0), and the buttons on the tile sit above it. */}
              <Link href={href} title={lead.title}
                className={cn("min-w-0 text-[15px] font-bold leading-tight truncate after:absolute after:inset-0 after:content-[''] focus-visible:outline-none",
                  isHidden ? "text-slate-400" : "text-slate-900")}>
                {lead.title}
              </Link>
              {isHidden && (
                <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-500">
                  <EyeOff className="h-2.5 w-2.5" aria-hidden="true" /> Hidden
                </span>
              )}
            </div>
            {contactName && (
              <p className="text-[12px] text-slate-500 truncate mt-0.5">{contactName}{viaOwner ? <span className="text-slate-400"> · via {viaOwner}</span> : null}</p>
            )}
          </div>
          <div className="relative shrink-0">
            <LeadMenu lead={lead} menuOpenId={menuOpenId}
              onMenuToggle={onMenuToggle} onDelete={onDelete} onHide={onHide} onAddToPipeline={onAddToPipeline} />
          </div>
        </div>

        {/* Status + score badges */}
        <div className="flex items-center gap-2 flex-wrap">
          <StatusChip lead={lead} />
          {(scoringMode === "score" || scoringMode === "both") && (
            <ScoreBadge lead={lead} ladder={scoreLadder} />
          )}
          <PointsChip lead={lead} />
          <ReturningChip lead={lead} />
          <MayBeFakeChip lead={lead} />
          <NotAnEnquiryChip lead={lead} />
        </div>

        {/* In a tile there is room for the reason itself, and the
            reason is the only part an agent can actually check. */}
        {lead.ai_verdict === "not_enquiry" && lead.ai_reason && (
          <p className="rounded-xl bg-amber-50/70 px-3 py-2 text-[11.5px] leading-relaxed text-amber-900">
            {lead.ai_reason}
          </p>
        )}

        {/* Phone + district */}
        <div className="space-y-1.5">
          {phone && (
            <div className="flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-2">
              <Phone className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
              <span className="text-[13px] font-medium text-slate-700 tracking-wide tabular-nums">{phone}</span>
            </div>
          )}
          {lead.district && (
            <div className="flex items-center gap-2 px-1">
              <MapPin className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate text-[12px] text-slate-500">
                {lead.district}{lead.place ? `, ${lead.place}` : ""}
              </span>
            </div>
          )}
        </div>

        {/* Footer: assignee + time */}
        <div className="mt-auto flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
          {lead.assignee ? (
            <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-slate-600">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-indigo-100 text-[10px] font-bold text-indigo-700 shrink-0" aria-hidden="true">
                {firstLetter(personName(lead.assignee))}
              </span>
              <span className="truncate">{personName(lead.assignee)}</span>
            </span>
          ) : showPick ? (
            <button type="button" disabled={picking}
              onClick={(e) => { e.stopPropagation(); onPick(lead.id) }}
              className="relative z-10 inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-[11px] font-bold text-primary-foreground hover:bg-primary/90 transition-colors shadow-sm disabled:opacity-60">
              {picking && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              Pick lead
            </button>
          ) : (
            <span className="text-[11px] text-slate-400 flex items-center gap-1">
              <User className="h-3 w-3" aria-hidden="true" /> Unassigned
            </span>
          )}
          <div className="flex items-center gap-2 shrink-0">
            <SourceBadge source={lead.source} sources={sources} />
            <span className="flex items-center gap-1 text-[11px] text-slate-400">
              <Clock className="h-3 w-3" aria-hidden="true" />
              {relTime(lead.updated_at)}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---- table row ----

/** One action in the bulk bar. Small, quiet, and identical to its
 *  neighbours — these are a row of equals, and styling one of them as
 *  primary would suggest an order they do not have. */
function BulkButton({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="h-7 rounded-lg border border-indigo-200 bg-white px-2.5 text-[12px] font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50"
    >
      {children}
    </button>
  )
}

function LeadRow({
  lead, index, tab, scoringMode, scoreLadder, menuOpenId, sources, href, picking, onPick, onOpen, onMenuToggle, onDelete, onHide, onAddToPipeline,
  selected, onToggleSelect, sla,
}: {
  lead: Lead; index: number; tab: string; scoringMode: string; scoreLadder: string[]; menuOpenId: string | null
  sources: { icon: string; label: string }[]
  href: string; picking: boolean
  onPick: (id: string) => void; onOpen: (id: string) => void
  onMenuToggle: (id: string) => void
  onDelete: (id: string) => void
  onHide: (id: string, hidden: boolean) => void
  onAddToPipeline: (lead: Lead) => void
  selected: boolean
  onToggleSelect: (id: string) => void
  sla: SlaThresholds
}) {
  // The person the lead is for; the number's owner shown beside it when different.
  const contactName = lead.person?.name ?? lead.contact?.name
  const viaOwner = lead.person && lead.contact?.name && lead.contact.name !== lead.person.name ? lead.contact.name : null
  const phone = lead.contact?.phone ?? ""
  const ini = initials(contactName, phone)
  const isHidden = (lead as unknown as Record<string, unknown>).is_hidden === true
  const isNew = lead.status === "new" && tab === "all"
  const isOdd = index % 2 !== 0
  const isUnassigned = !lead.assignee
  const showPick = isUnassigned && (tab === "new_pool" || tab === "all" || tab === "follow_up")
  // A coloured edge rather than a coloured row: the row already carries
  // selection and new-lead states, and a third full-row colour would
  // fight them. The bar reads down a long list in one glance.
  const slaState = slaStateFor(lead, sla)

  return (
    <tr onClick={(e) => {
        // Links, buttons and boxes in the row do their own thing.
        if ((e.target as HTMLElement).closest("a,button,input,select,label")) return
        onOpen(lead.id)
      }}
      className={cn(
        "group border-b border-slate-100 cursor-pointer transition-colors",
        SLA_STYLES[slaState].bar,
        selected
          ? "bg-indigo-50 hover:bg-indigo-100/70"
          : isNew
            ? "bg-indigo-50/50 hover:bg-indigo-100/60"
            : isOdd
              ? "bg-slate-50/60 hover:bg-indigo-50/40"
              : "bg-white hover:bg-indigo-50/40"
      )}>
      {/* stopPropagation, or ticking a row would also open it. */}
      <td className="w-10 pl-5 pr-0 py-3.5" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          checked={selected}
          onChange={() => onToggleSelect(lead.id)}
          aria-label={`Select ${lead.contact?.name ?? lead.title}`}
          className="h-3.5 w-3.5 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-400"
        />
      </td>
      <td className="px-5 py-3.5">
        <div className="flex items-center gap-3">
          {/* New indicator */}
          {isNew && <span className="h-2 w-2 rounded-full bg-indigo-500 shrink-0" aria-hidden="true" />}
          <div className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[12px] font-bold",
            isHidden ? "bg-slate-100 text-slate-400" : isNew ? "bg-indigo-600 text-white" : "bg-indigo-100 text-indigo-700"
          )} aria-hidden="true">{ini}</div>
          <div className="min-w-0">
            <Link href={href} title={lead.title} className={cn("block text-[13px] font-semibold truncate hover:underline", isHidden ? "text-slate-400" : "text-slate-900")}>
              {lead.title}
            </Link>
          </div>
          {/* A mark, not a removal. See src/lib/leads/ai-detect.ts —
              the lead keeps its place in the pool and the agent
              decides; this only says where to start. */}
          <ReturningChip lead={lead} />
          <MayBeFakeChip lead={lead} />
          <NotAnEnquiryChip lead={lead} />
          {isHidden && <EyeOff className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-label="Hidden from agents" />}
        </div>
      </td>
      <td className="px-4 py-3.5">
        <StatusChip lead={lead} />
      </td>
      <td className="px-4 py-3.5 hidden md:table-cell">
        {(scoringMode === "score" || scoringMode === "both")
          ? <span className="inline-flex items-center gap-1.5"><ScoreBadge lead={lead} ladder={scoreLadder} /><PointsChip lead={lead} /></span>
          : typeof lead.score_points === "number" ? <PointsChip lead={lead} /> : <span className="text-slate-300">—</span>}
      </td>
      <td className="px-4 py-3.5 hidden lg:table-cell">
        <SourceBadge source={lead.source} sources={sources} />
      </td>
      <td className="px-4 py-3.5 hidden lg:table-cell">
        {(contactName || phone) ? (
          <div className="flex flex-col gap-0.5">
            {contactName && <span className="text-[12px] font-medium text-slate-700">{contactName}{viaOwner ? <span className="font-normal text-slate-400"> · via {viaOwner}</span> : null}</span>}
            {phone && (
              <span className="flex items-center gap-1 text-[11px] text-slate-500">
                <Phone className="h-2.5 w-2.5 text-slate-400" aria-hidden="true" /><span className="tabular-nums">{phone}</span>
              </span>
            )}
          </div>
        ) : <span className="text-slate-300">—</span>}
      </td>
      <td className="px-4 py-3.5 hidden xl:table-cell text-[12px] text-slate-500">
        {lead.district
          ? <span className="flex items-center gap-1"><MapPin className="h-3 w-3 text-slate-400" aria-hidden="true" />{lead.district}</span>
          : <span className="text-slate-300">—</span>}
      </td>
      <td className="px-4 py-3.5 hidden lg:table-cell">
        {lead.assignee ? (
          <span className="text-[12px] text-slate-600">
            {personName(lead.assignee)}
          </span>
        ) : showPick ? (
          <button type="button" disabled={picking}
            onClick={(e) => { e.stopPropagation(); onPick(lead.id) }}
            className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-semibold text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-60">
            {picking && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
            Pick
          </button>
        ) : (
          <span className="text-[11px] text-slate-400">Unassigned</span>
        )}
      </td>
      <td className="px-4 py-3.5 hidden xl:table-cell text-[11px] text-slate-400">
        {/* Said in words when it is late. "2 days ago" is a fact;
            "2d untouched" in red is the same fact with the point made. */}
        {slaState === "ok" ? (
          relTime(lead.updated_at)
        ) : (
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium",
              SLA_STYLES[slaState].chip,
            )}
            title={`Last touched ${relTime(lead.updated_at)}`}
          >
            <span className={cn("h-1.5 w-1.5 rounded-full", SLA_STYLES[slaState].dot)} aria-hidden="true" />
            {describeUntouched(lead.updated_at)}
          </span>
        )}
      </td>
      <td className="px-4 py-3.5">
        <div className="flex items-center justify-end gap-1">
          <div className="relative">
            <LeadMenu lead={lead} menuOpenId={menuOpenId}
              onMenuToggle={onMenuToggle} onDelete={onDelete} onHide={onHide} onAddToPipeline={onAddToPipeline} />
          </div>
          <ChevronRight className="h-4 w-4 text-slate-300 group-hover:text-indigo-400 transition-colors" aria-hidden="true" />
        </div>
      </td>
    </tr>
  )
}

// ---- follow-up row ----

const FU_STATUS_CHIP: Record<string, string> = {
  pending:   "bg-amber-50 text-amber-700 border-amber-200",
  done:      "bg-emerald-50 text-emerald-700 border-emerald-200",
  missed:    "bg-rose-50 text-rose-700 border-rose-200",
  cancelled: "bg-slate-100 text-slate-500 border-slate-200",
}

const FU_STATUS_LABEL: Record<string, string> = { pending: "Pending", done: "Done", missed: "Missed", cancelled: "Cancelled" }

function FollowUpRow({ item, index, onNavigate }: {
  item: FollowUp; index: number; onNavigate: (id: string) => void
}) {
  const isOdd = index % 2 !== 0
  const overdue = item.status === "pending" && isPast(item.due_at)

  return (
    <tr
      onClick={() => item.lead && onNavigate(item.lead.id)}
      className={cn(
        "group border-b border-slate-100 transition-colors",
        item.lead ? "cursor-pointer" : "",
        overdue
          ? "bg-rose-50/40 hover:bg-rose-50/70"
          : isOdd ? "bg-slate-50/60 hover:bg-amber-50/40" : "bg-white hover:bg-amber-50/40"
      )}>
      <td className="px-5 py-3.5">
        <div className="flex items-center gap-2">
          <div className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
            overdue ? "bg-rose-100" : "bg-amber-50")}>
            <Bell className={cn("h-3.5 w-3.5", overdue ? "text-rose-500" : "text-amber-500")} />
          </div>
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-slate-800 truncate">
              {item.lead?.title ?? item.contact?.name ?? "—"}
            </p>
            {item.note && <p className="text-[11px] text-slate-400 truncate">{item.note}</p>}
          </div>
        </div>
      </td>
      <td className="px-4 py-3.5">
        <span className={cn("rounded-full border px-2.5 py-1 text-[11px] font-bold",
          FU_STATUS_CHIP[item.status] ?? "bg-slate-50 text-slate-600 border-slate-200")}>
          {FU_STATUS_LABEL[item.status] ?? item.status}
        </span>
      </td>
      <td className="px-4 py-3.5">
        <span className={cn("flex items-center gap-1 text-[12px]",
          overdue ? "font-semibold text-rose-700" : "text-slate-600")}>
          <Calendar className="h-3 w-3 text-slate-400 shrink-0" />
          {fmtDate(item.due_at)}
          {overdue && <span className="ml-1 rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">Overdue</span>}
        </span>
      </td>
      <td className="px-4 py-3.5 hidden lg:table-cell text-[12px] text-slate-500">
        {item.assignee?.profile?.full_name ?? item.assignee?.email ?? "—"}
      </td>
    </tr>
  )
}

// ---- skeletons ----

function SkeletonTile() {
  return (
    <div className="bg-white rounded-2xl border border-slate-100 overflow-hidden animate-pulse">
      <div className="h-1 bg-slate-100" />
      <div className="p-5 space-y-4">
        <div className="flex items-start gap-3">
          <div className="h-12 w-12 rounded-2xl bg-slate-100 shrink-0" />
          <div className="flex-1 space-y-2 pt-1">
            <div className="h-4 w-3/4 rounded-lg bg-slate-100" />
            <div className="h-3 w-1/2 rounded-lg bg-slate-100" />
          </div>
        </div>
        <div className="flex gap-2">
          <div className="h-6 w-20 rounded-full bg-slate-100" />
          <div className="h-6 w-14 rounded-full bg-slate-100" />
        </div>
        <div className="h-9 rounded-xl bg-slate-100" />
        <div className="flex justify-between pt-1 border-t border-slate-100">
          <div className="h-4 w-24 rounded bg-slate-100" />
          <div className="h-4 w-16 rounded bg-slate-100" />
        </div>
      </div>
    </div>
  )
}

function SkeletonRow({ cols = 8 }: { cols?: number }) {
  return (
    <tr className="border-b border-slate-100 animate-pulse">
      <td className="px-5 py-3.5"><div className="flex gap-3 items-center"><div className="h-9 w-9 rounded-xl bg-slate-100 shrink-0" /><div className="h-4 w-32 rounded bg-slate-100" /></div></td>
      <td className="px-4 py-3.5"><div className="h-5 w-20 rounded-full bg-slate-100" /></td>
      {cols > 2 && <><td className="px-4 py-3.5 hidden md:table-cell"><div className="h-4 w-14 rounded bg-slate-100" /></td><td className="px-4 py-3.5 hidden lg:table-cell"><div className="h-4 w-28 rounded bg-slate-100" /></td></>}
      {cols > 4 && <><td className="px-4 py-3.5 hidden xl:table-cell"><div className="h-4 w-20 rounded bg-slate-100" /></td><td className="px-4 py-3.5 hidden lg:table-cell"><div className="h-4 w-20 rounded bg-slate-100" /></td></>}
      {cols > 6 && <><td className="px-4 py-3.5 hidden xl:table-cell"><div className="h-4 w-12 rounded bg-slate-100" /></td><td className="px-4 py-3.5" /></>}
    </tr>
  )
}

// ---- page ----

/** Narrower than Tailwind's sm:, which is where the view toggle itself
 *  disappears — so this is the width at which the table stops being
 *  reachable, not merely cramped. */
const LEADS_TABLE_MIN_WIDTH = 640

/** Re-read the preferred view when the window is resized across the phone width. */
function subscribeToWidth(onChange: () => void) {
  window.addEventListener("resize", onChange)
  return () => window.removeEventListener("resize", onChange)
}

function preferredLeadsView(): "tiles" | "table" {
  // Server render, and any browser that refuses storage: the table is
  // the default, and a phone corrects itself on the first effect.
  if (typeof window === "undefined") return "table"
  if (window.innerWidth < LEADS_TABLE_MIN_WIDTH) return "tiles"
  try {
    return window.localStorage.getItem("leads-view") === "tiles" ? "tiles" : "table"
  } catch {
    return "table"
  }
}

/**
 * useSearchParams has to sit behind a Suspense boundary.
 *
 * Next builds this page ahead of a request, where no address exists
 * yet, and a component reading the query string there has nothing to
 * read. Without a boundary that is a build error; with one, Next
 * renders the fallback during the build and the real thing as soon as
 * the address is known — which is immediately, in the browser.
 */
export default function LeadsPage() {
  return (
    <Suspense fallback={null}>
      <LeadsV2 />
    </Suspense>
  )
}

function LeadsV2() {
  const router = useRouter()
  const { canViewAllLeads, userId } = useAuth()
  // New Pool, always.
  //
  // It used to open on "Mine", on the reasoning that a claimed lead is
  // where the work is. That is true once a day is under way and wrong
  // at the start of one: what nobody has picked up is the only thing on
  // this page with a clock running on it, and it is the thing that goes
  // cold while everybody looks at their own list.
  //
  // A ?tab= in the address still wins, which is what makes the floating
  // alert's link land where it says it will — it did not before,
  // because nothing here read the address at all.
  // Read through useSearchParams, not window.
  //
  // Reading window.location during the initial render makes the server
  // and the client disagree: the server has no window so it returned
  // "new_pool", while a browser opening /leads?tab=closed returned
  // "closed" — and React treats that difference as a hydration failure,
  // which on this version throws rather than patching it up. Arriving
  // from the waiting-leads alert, which is precisely what puts ?tab= in
  // the address, was enough to break the page.
  //
  // useSearchParams has the same answer in both places, because the
  // route is rendered per request.
  const searchParams = useSearchParams()
  const [tab, setTab] = useState(() => {
    const asked = searchParams.get("tab")
    return asked && TABS.some((t) => t.key === asked) ? asked : "new_pool"
  })
  const [sla, setSla] = useState<SlaThresholds>(DEFAULT_SLA)
  const [duplicateCount, setDuplicateCount] = useState(0)
  const [duplicatesOpen, setDuplicatesOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [leads, setLeads] = useState<Lead[]>([])
  const [followUps, setFollowUps] = useState<FollowUp[]>([])
  // The Tasks tab loads and polls its own list (components/leads/my-tasks-tab.tsx).
  const [taskCount, setTaskCount] = useState(0)
  const [tasksReload, setTasksReload] = useState(0)
  const [tags, setTags] = useState<TagItem[]>([])
  const [activeTagId, setActiveTagId] = useState(() => searchParams.get("tag") ?? "")
  const [scoreFilter, setScoreFilter] = useState(() => searchParams.get("score") ?? "")
  const [districtFilter, setDistrictFilter] = useState(() => searchParams.get("district") ?? "")
  const [search, setSearch] = useState(() => searchParams.get("q") ?? "")
  const [searchQ, setSearchQ] = useState(() => searchParams.get("q") ?? "")
  /** The business's own districts (Settings → Leads); none = no district filter. */
  const [districts, setDistricts] = useState<string[]>([])
  /** How many leads match on the server; the list holds the pages loaded so far. */
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [pickingId, setPickingId] = useState<string | null>(null)
  const [bulkCloseOpen, setBulkCloseOpen] = useState(false)
  const confirm = useConfirm()
  const [aiLeadEnabled, setAiLeadEnabled] = useState(false)
  // Lead AI step 2: the 0-100 score, sortable only while the agent is on (the list says so).
  const [scoresOn, setScoresOn] = useState(false)
  const [scoreSortNote, setScoreSortNote] = useState<"capped" | "unavailable" | null>(null)
  const [sortByScore, setSortByScore] = useState(() => searchParams.get("sort") === "score")
  const [scoringMode, setScoringMode] = useState("score")
  const [scoreOptions, setScoreOptions] = useState<{ icon: string; label: string }[]>([
    { icon: "🔥", label: "Hot" }, { icon: "🌡️", label: "Warm" }, { icon: "❄️", label: "Cold" },
  ])
  /** The account's own levels, hottest first, as plain labels — what
   *  the decay steps down. Derived rather than stored so it cannot
   *  drift from the list people edit in Settings. */
  const scoreLadder = useMemo(() => scoreOptions.map((o) => o.label), [scoreOptions])
  const [sourceOptions, setSourceOptions] = useState<{ icon: string; label: string }[]>([
    { icon: "", label: "WhatsApp" }, { icon: "", label: "Instagram" }, { icon: "", label: "Facebook" },
    { icon: "🌐", label: "Website" }, { icon: "📣", label: "Campaign" },
    { icon: "🔗", label: "Referral" }, { icon: "👤", label: "Manual" }, { icon: "📝", label: "Other" },
  ])
  const [loading, setLoading] = useState(true)
  // Table by default on a desktop, tiles on a phone, and whatever you
  // last chose after that.
  //
  // The two halves are not a compromise. The table is the view people
  // actually work a lead list in — every lead, every column, sortable —
  // and it was reachable only by finding a toggle. But the toggle is
  // hidden under sm:, so defaulting to table on a phone would strand
  // somebody in a view they cannot read and cannot leave.
  //
  // Read lazily so the first paint is already right: a default applied
  // in an effect flashes the wrong layout on every load.
  // The server cannot know the screen width, so it renders the table and
  // the browser switches after hydration (useSyncExternalStore) — reading
  // window during the first render made server and browser disagree on a
  // phone (a hydration error). A choice made here wins over the default.
  const preferredView = useSyncExternalStore(subscribeToWidth, preferredLeadsView, () => "table" as const)
  const [chosenView, setView] = useState<"tiles" | "table" | null>(null)
  const view = chosenView ?? preferredView

  /** Remembers the choice, so the default is only ever a starting
   *  point. Storage can throw in a private window; the view still
   *  changes, it simply is not remembered. */
  const chooseView = useCallback((next: "tiles" | "table") => {
    setView(next)
    try {
      window.localStorage.setItem("leads-view", next)
    } catch {
      /* not remembering is not worth failing over */
    }
  }, [])
  const [createOpen, setCreateOpen] = useState(false)
  const [followUpOpen, setFollowUpOpen] = useState(false)
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null)
  const [pipelineLead, setPipelineLead] = useState<Lead | null>(null)

  // An open card menu closes on Escape.
  useEffect(() => {
    if (!menuOpenId) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpenId(null) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [menuOpenId])
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const isLeadTab = !["follow_ups", "tasks", "funnel", "to_review"].includes(tab)
  // On the Follow-up tabs, the thing people come to add is a call to
  // make at a time, not a lead — so that is what the button opens.
  const isFollowUpTab = tab === "follow_up" || tab === "follow_ups"
  const openCreate = () => (isFollowUpTab ? setFollowUpOpen(true) : setCreateOpen(true))

  const effectiveTab = (!canViewAllLeads && tab === "all") ? "new_pool" : tab

  // Each load is numbered, and only the newest may write to the screen:
  // a search typed while an earlier one was still on its way could
  // otherwise land last and leave results for the older words.
  const loadSeq = useRef(0)
  const listParams = useCallback((pageNo: number) => {
    const params = new URLSearchParams({ tab: effectiveTab, page: String(pageNo), limit: String(PAGE_SIZE) })
    if (activeTagId) params.set("tag_id", activeTagId)
    if (searchQ) params.set("q", searchQ)
    if (scoreFilter) params.set("score", scoreFilter)
    if (districtFilter) params.set("district", districtFilter)
    if (sortByScore) params.set("sort", "score")
    return params
  }, [effectiveTab, activeTagId, searchQ, scoreFilter, districtFilter, sortByScore])

  const loadData = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      if (tab === "follow_ups") {
        const r = await apiFetch("/api/follow-ups?limit=100").then((x) => x.json())
        if (seq !== loadSeq.current) return
        setFollowUps(Array.isArray(r?.followUps) ? r.followUps : Array.isArray(r) ? r : [])
      } else if (tab === "tasks") {
        // Nothing to load here: the tab fetches its own list.
      } else {
        // The list must load; tags and settings may fail without hiding it.
        const [lr, tr, sr] = await Promise.all([
          apiFetch(`/api/leads?${listParams(0)}`).then((r) => r.json()),
          fetch("/api/tags").then((r): Promise<TagsReply> => (r.ok ? r.json() : Promise.resolve({}))).catch((): TagsReply => ({})),
          fetch("/api/leads/settings").then((r): Promise<SettingsReply> => (r.ok ? r.json() : Promise.resolve({}))).catch((): SettingsReply => ({})),
        ])
        if (seq !== loadSeq.current) return
        const list: Lead[] = Array.isArray(lr?.leads) ? lr.leads : []
        setLeads(list)
        setPage(0)
        setTotal(typeof lr?.total === "number" ? lr.total : list.length)
        setScoresOn(lr?.scores_on === true)
        setScoreSortNote(lr?.score_sort === "capped" || lr?.score_sort === "unavailable" ? lr.score_sort : null)
        setTags(Array.isArray(tr?.tags) ? tr.tags : [])
        if (Array.isArray(sr?.districts)) {
          setDistricts((sr.districts as unknown[]).map((d) => (typeof d === "string" ? d : (d as { label?: string })?.label ?? "")).filter(Boolean))
        }
        setScoringMode(sr.scoring_mode ?? "score")
        setAiLeadEnabled(sr.ai_lead_enabled === true)
        setSla({
          warnHours: typeof sr.sla_warn_hours === "number" ? sr.sla_warn_hours : DEFAULT_SLA.warnHours,
          breachHours:
            typeof sr.sla_breach_hours === "number" ? sr.sla_breach_hours : DEFAULT_SLA.breachHours,
        })
        if (Array.isArray(sr.score_options) && sr.score_options.length > 0) {
          setScoreOptions(sr.score_options.map((v: unknown) =>
            typeof v === "string" ? { icon: "", label: v } : v as { icon: string; label: string }
          ))
        }
        if (Array.isArray(sr.lead_sources) && sr.lead_sources.length > 0) {
          setSourceOptions(sr.lead_sources.map((v: unknown) =>
            typeof v === "string" ? { icon: "", label: v } : v as { icon: string; label: string }
          ))
        }
      }
    } catch (err) {
      console.error("[leads] load failed:", err)
      if (seq === loadSeq.current) toast.error(errorText(err, "Could not load the leads."))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [tab, listParams])

  /** The next page, added under the ones on screen. A newer load wins. */
  async function loadMore() {
    if (loadingMore) return
    const seq = loadSeq.current
    const next = page + 1
    setLoadingMore(true)
    try {
      const lr = await apiFetch(`/api/leads?${listParams(next)}`).then((r) => r.json())
      if (seq !== loadSeq.current) return
      const more: Lead[] = Array.isArray(lr?.leads) ? lr.leads : []
      setLeads((prev) => {
        const seen = new Set(prev.map((l) => l.id))
        return [...prev, ...more.filter((l) => !seen.has(l.id))]
      })
      setPage(next)
      if (typeof lr?.total === "number") setTotal(lr.total)
    } catch (err) {
      console.error("[leads] load more failed:", err)
      toast.error(errorText(err, "Could not load more leads."))
    } finally {
      setLoadingMore(false)
    }
  }

  // The address carries the tab and filters, so a reload or a shared
  // link opens the same list.
  useEffect(() => {
    const params = new URLSearchParams()
    if (tab !== "new_pool") params.set("tab", tab)
    if (searchQ) params.set("q", searchQ)
    if (scoreFilter) params.set("score", scoreFilter)
    if (districtFilter) params.set("district", districtFilter)
    if (activeTagId) params.set("tag", activeTagId)
    if (sortByScore) params.set("sort", "score")
    const group = new URLSearchParams(window.location.search).get("group")
    if (tab === "tasks" && group) params.set("group", group)
    const next = params.toString()
    if (next !== window.location.search.replace(/^\?/, "")) {
      const path = window.location.pathname
      router.replace(next ? `${path}?${next}` : path, { scroll: false })
    }
  }, [tab, searchQ, scoreFilter, districtFilter, activeTagId, sortByScore, router])

  // A selection that survives a tab or search change would apply to
  // leads the person is no longer looking at.
  useEffect(() => {
    setSelectedIds(new Set())
  }, [tab, activeTagId, searchQ, scoreFilter, districtFilter])

  useEffect(() => { loadData() }, [loadData])

  const insertReloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (insertReloadTimer.current) clearTimeout(insertReloadTimer.current)
  }, [])

  // Real-time: update the leads list instantly when any lead is patched
  useRealtime({
    channelName: "leads-list-realtime",
    onLeadEvent: useCallback((event) => {
      if (event.eventType === "UPDATE") {
        setLeads((prev) =>
          prev.map((l) => l.id === event.new.id ? { ...l, ...event.new } : l)
        )
      } else if (event.eventType === "INSERT") {
        // Reload to get the new lead with all includes (contact, assignee).
        // A burst (Lead Ads, a broadcast's replies) waits a moment and
        // reloads once, instead of three lists per lead per open tab.
        if (insertReloadTimer.current) clearTimeout(insertReloadTimer.current)
        insertReloadTimer.current = setTimeout(() => {
          insertReloadTimer.current = null
          loadData()
        }, 1500)
      }
    }, [loadData]),
  })

  function handleSearchChange(v: string) {
    setSearch(v)
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => setSearchQ(v), 350)
  }

  async function handlePick(id: string) {
    if (pickingId) return
    setPickingId(id)
    try {
      await apiFetch(`/api/leads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claim: true }),
      })
      toast.success("Lead claimed")
      await loadData()
    } catch (err) {
      console.error("[leads] claim failed:", err)
      toast.error(errorText(err, "Could not claim this lead."))
    } finally {
      setPickingId(null)
    }
  }

  async function handleDelete(id: string) {
    const lead = leads.find((l) => l.id === id)
    const ok = await confirm({
      title: "Delete this lead?",
      description: `“${lead?.title ?? "This lead"}” and its activity history are deleted for good. This cannot be undone.`,
      confirmLabel: "Delete lead",
      variant: "destructive",
    })
    if (!ok) return
    try {
      await apiFetch(`/api/leads/${id}`, { method: "DELETE" })
      toast.success("Lead deleted")
      await loadData()
    } catch (err) {
      console.error("[leads] delete failed:", err)
      toast.error(errorText(err, "Could not delete this lead."))
    }
  }

  // Only what is on screen. A "select all" that quietly picks up rows on
  // page four is how somebody changes forty leads they never saw.
  const allOnPageSelected = leads.length > 0 && leads.every((l) => selectedIds.has(l.id))

  function toggleSelectAll() {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allOnPageSelected) for (const l of leads) next.delete(l.id)
      else for (const l of leads) next.add(l.id)
      return next
    })
  }

  /**
   * How many contacts have more than one open lead.
   *
   * Its own request rather than part of the list: the list is one page
   * of fifty and duplicates are an account-wide fact, so counting them
   * from what happens to be on screen would report almost none of them.
   * Quiet on failure — a missing badge is not worth an error toast on a
   * page somebody opened to do something else.
   */
  const countDuplicates = useCallback(async () => {
    try {
      const res = await fetch("/api/leads/duplicates")
      if (!res.ok) return
      const data = await res.json()
      setDuplicateCount(typeof data.total === "number" ? data.total : 0)
    } catch {
      /* the badge simply does not appear */
    }
  }, [])

  useEffect(() => { void countDuplicates() }, [countDuplicates])

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /**
   * Applies one change to everything ticked.
   *
   * One request, not one per lead: fifty round trips is fifty chances to
   * fail halfway, and a half-applied bulk change is invisible once the
   * list reloads. The server reports what it actually touched, and that
   * number is what gets shown — "42 updated, 8 skipped" is the truth
   * when eight of them belonged to somebody else.
   */
  /**
   * Answer the assistant about the leads it flagged.
   *
   * "accepted" always means the assistant was right, whichever kind of
   * row it was — here that means these were never enquiries, so they
   * close. "rejected" clears the flag and leaves the lead untouched.
   */
  async function reviewFlagged(decision: "accepted" | "rejected") {
    if (selectedIds.size === 0 || bulkBusy) return
    setBulkBusy(true)
    try {
      const res = await apiFetch("/api/leads/ai-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lead_ids: [...selectedIds], decision }),
      })
      const data = await res.json().catch(() => ({}))
      toast.success(
        decision === "accepted"
          ? `${data.accepted} closed as not an enquiry`
          : `${data.rejected} kept — flag removed`,
      )
      setSelectedIds(new Set())
      await loadData()
    } catch (err) {
      console.error("[leads] review failed:", err)
      toast.error(errorText(err, "Could not save that."))
    } finally {
      setBulkBusy(false)
    }
  }

  // Managers: "Assign to" anyone on the team, or share the selection out in turn.
  const [teamMembers, setTeamMembers] = useState<Array<{ user_id: string; full_name: string | null; email: string | null; role?: string }>>([])
  const [bulkWithChats, setBulkWithChats] = useState(true)
  useEffect(() => {
    if (!canViewAllLeads) return
    let current = true
    fetch("/api/account/members", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { members: [] }))
      .then((j: { members?: Array<{ user_id: string; full_name: string | null; email: string | null; role?: string }> }) => {
        if (current) setTeamMembers((j.members ?? []).filter((m) => m.role !== "viewer"))
      })
      .catch((err) => console.warn("[leads] members failed:", err))
    return () => { current = false }
  }, [canViewAllLeads])

  async function applyBulk(patch: Record<string, unknown>, what: string) {
    if (selectedIds.size === 0 || bulkBusy) return
    setBulkBusy(true)
    try {
      const res = await apiFetch("/api/leads/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selectedIds], ...patch }),
      })
      const data = await res.json().catch(() => ({}))
      const given = data.given as Record<string, number> | undefined
      toast.success(
        given
          ? `${data.updated} shared out: ${Object.entries(given).map(([n, c]) => `${n} ${c}`).join(", ")}`
          : data.skipped > 0
            ? `${data.updated} ${what} — ${data.skipped} skipped, not yours to change`
            : `${data.updated} ${what}`,
      )
      setSelectedIds(new Set())
      await loadData()
    } catch (err) {
      console.error("[leads] bulk change failed:", err)
      toast.error(errorText(err, "Could not apply that change."))
    } finally {
      setBulkBusy(false)
    }
  }

  /** The selected leads' branch (a supervisor's own choice); null = follow the number again. */
  async function applyBulkBranch(branchId: string | null, name: string) {
    if (selectedIds.size === 0 || bulkBusy) return
    setBulkBusy(true)
    try {
      const res = await apiFetch("/api/leads/bulk-branch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selectedIds], branch_id: branchId }),
      })
      const data = (await res.json().catch(() => ({}))) as { updated?: number; skipped?: number; unassigned?: number }
      const message = bulkBranchMessage(data, branchId === null ? null : name)
      if ((data.updated ?? 0) === 0) toast.info(message)
      else toast.success(message)
      setSelectedIds(new Set())
      await loadData()
    } catch (err) {
      console.error("[leads] bulk branch failed:", err)
      toast.error(errorText(err, "Could not set the branch."))
    } finally {
      setBulkBusy(false)
    }
  }

  /** One tag added to, or removed from, the people behind the selected leads. */
  async function applyBulkTag(op: "add" | "remove", tagId: string) {
    if (selectedIds.size === 0 || bulkBusy) return
    const tag = tags.find((t) => t.id === tagId)
    setBulkBusy(true)
    try {
      const res = await apiFetch("/api/leads/bulk-tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selectedIds], tag_id: tagId, op }),
      })
      const data = (await res.json().catch(() => ({}))) as { changed?: number; people?: number; skippedNoContact?: number; skippedNotYours?: number }
      const skipped = (data.skippedNoContact ?? 0) + (data.skippedNotYours ?? 0)
      const did = op === "add" ? `“${tag?.name ?? "Tag"}” added` : `“${tag?.name ?? "Tag"}” removed`
      toast.success(`${did} for ${data.people ?? 0} ${data.people === 1 ? "person" : "people"}${skipped > 0 ? ` — ${skipped} skipped (no contact, or not yours)` : ""}`)
      setSelectedIds(new Set())
      await loadData()
    } catch (err) {
      console.error("[leads] bulk tag failed:", err)
      toast.error(errorText(err, "Could not change the tag."))
    } finally {
      setBulkBusy(false)
    }
  }

  async function handleHide(id: string, hide: boolean) {
    try {
      await apiFetch(`/api/leads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_hidden: hide }),
      })
      toast.success(hide ? "Lead hidden from agents" : "Lead visible to agents")
      loadData()
    } catch (err) {
      console.error("[leads] visibility failed:", err)
      toast.error(errorText(err, "Could not change who sees this lead."))
    }
  }

  // The funnel is a report about the whole team's work, so it is
  // offered to the people whose job that is. An agent's own conversion
  // rate shown beside the team's invites a comparison this page was not
  // asked to make.
  //
  // Suggested is hidden until the account switches AI lead detection on
  // in Settings. A tab that can never fill teaches people the page has
  // dead ends in it.
  const visibleTabs = (canViewAllLeads
    ? TABS
    : TABS.filter((t) => t.key !== "all" && t.key !== "funnel")
  ).filter((t) => (t.key !== "to_review" && t.key !== "not_enquiry") || aiLeadEnabled)

  const listCount =
    tab === "funnel" || tab === "to_review"
      ? 0
      : isLeadTab
        ? total
        : tab === "follow_ups"
          ? followUps.length
          : taskCount
  const hasFilters = Boolean(searchQ || scoreFilter || districtFilter || activeTagId)
  function clearFilters() {
    setSearch(""); setSearchQ(""); setScoreFilter(""); setDistrictFilter(""); setActiveTagId("")
  }
  const leadHref = (id: string) => `/leads/${id}?from=${encodeURIComponent(effectiveTab)}`

  return (
    <div className="min-h-full">
      {/* Page header */}
      <div className="border-b border-slate-200 bg-white px-4 sm:px-6 py-4 sticky top-0 z-10">
        <div className="flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-50">
              <TrendingUp className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            </div>
            <div>
              <h1 className="text-[15px] font-semibold text-slate-900">Leads</h1>
              <p className="text-[11px] text-slate-500 tabular-nums" aria-live="polite">
                {loading ? "Loading…" : `${listCount} ${tab === "follow_ups" ? "follow-up" : tab === "tasks" ? "task" : "lead"}${listCount !== 1 ? "s" : ""}`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={tab === "tasks" ? () => setTasksReload((n) => n + 1) : loadData}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 transition-colors" title="Refresh" aria-label="Refresh">
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
            </button>
            {/* Only when there is something to fix. A button that
                always says zero is one people learn to ignore. */}
            <DuplicatesButton count={duplicateCount} onClick={() => setDuplicatesOpen(true)} />
            {/* Old bookings with several leads on one number: give each its person. */}
            {canViewAllLeads && (
              <Link href="/leads/split" className="flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-700 hover:bg-slate-50">
                <Users className="h-3.5 w-3.5" aria-hidden="true" /> People on one number
              </Link>
            )}
            <button type="button" onClick={openCreate}
              className={cn(
                "flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-semibold transition-colors",
                isFollowUpTab ? "bg-orange-600 text-white hover:bg-orange-700" : "bg-primary text-primary-foreground hover:bg-primary/90",
              )}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="sr-only xs:not-sr-only">{isFollowUpTab ? "New follow-up" : "New lead"}</span>
            </button>
          </div>
        </div>

        {/* Filters worth returning to. Sits above the tabs because it
            can change the tab, and a control that changes what is below
            it belongs above it. */}
        {isLeadTab && (
          <div className="mt-3">
            <SavedViews
              current={{
                tab,
                tagId: activeTagId,
                search: searchQ,
                score: scoreFilter,
                district: districtFilter,
              }}
              onApply={(f) => {
                setTab(f.tab || "mine")
                setActiveTagId(f.tagId ?? "")
                setScoreFilter(f.score ?? "")
                setDistrictFilter(f.district ?? "")
                setSearch(f.search ?? "")
                setSearchQ(f.search ?? "")
              }}
            />
          </div>
        )}

        {/* Tab menu */}
        <div className="mt-4">
          <div role="tablist" aria-label="Lead lists" className="flex overflow-x-auto scrollbar-hide">
            {visibleTabs.map((t) => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                className={cn(
                  "relative shrink-0 flex items-center gap-1.5 px-4 py-2.5 text-[13px] font-medium transition-colors whitespace-nowrap border-b-2",
                  tab === t.key
                    ? "border-indigo-600 text-slate-900"
                    : "border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300",
                )}>
                <span className={cn("h-2 w-2 rounded-full shrink-0", TAB_DOT[t.key] ?? "bg-slate-400")} aria-hidden="true" />
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Messages the Lead AI agent wrote, waiting for one click. Hidden while it is off or empty. */}
      <div className="px-4 sm:px-6 pt-3 empty:hidden"><LeadAgentDrafts /></div>

      {/* Filters bar — only for lead tabs. Stacked on mobile (search full-
          width, tags below), one row from sm: up. The view toggle only
          exists at sm:+ — mobile always gets tiles, a dense data table
          isn't a smaller-screen version of good UX, it's a different
          problem, so there's nothing to toggle to on a phone. */}
      {isLeadTab && (
        <div className="border-b border-slate-100 bg-white px-4 sm:px-6 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="relative w-full sm:flex-1 sm:max-w-xs shrink-0">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input autoComplete="off" type="search" name="lead-search" aria-label="Search leads"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-3 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 focus:bg-white outline-none transition-colors"
              placeholder="Search leads…"
              value={search}
              onChange={(e) => handleSearchChange(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide flex-1 min-w-0">
            {/* The two filters a saved view is usually made of — "my hot
                leads in Malappuram" is these plus a tab. Plain selects
                rather than chips: nineteen districts as chips would be
                the whole toolbar. */}
            <select
              value={scoreFilter}
              onChange={(e) => setScoreFilter(e.target.value)}
              aria-label="Filter by score"
              className={cn(
                "h-7 shrink-0 rounded-lg border px-2 text-[11.5px] outline-none transition-colors",
                scoreFilter
                  ? "border-indigo-200 bg-indigo-50 text-indigo-700"
                  : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
              )}
            >
              <option value="">Any score</option>
              {scoreOptions.map((o) => (
                <option key={o.label} value={o.label}>{optionText(o)}</option>
              ))}
            </select>

            {scoresOn && (
              <select
                value={sortByScore ? "score" : ""}
                onChange={(e) => setSortByScore(e.target.value === "score")}
                aria-label="Sort leads"
                className={cn(
                  "h-7 shrink-0 rounded-lg border px-2 text-[11.5px] transition-colors",
                  sortByScore
                    ? "border-indigo-200 bg-indigo-50 text-indigo-700"
                    : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
                )}
              >
                <option value="">Newest first</option>
                <option value="score">Best score first</option>
              </select>
            )}
            {scoresOn && sortByScore && scoreSortNote && (
              <span className="shrink-0 text-[11px] text-slate-500" role="status">
                {scoreSortNote === "capped" ? "Ordered among the newest 5,000 leads" : "Score order not ready yet, showing newest first"}
              </span>
            )}

            {(districts.length > 0 || districtFilter) && (
              <select
                value={districtFilter}
                onChange={(e) => setDistrictFilter(e.target.value)}
                aria-label="Filter by district"
                className={cn(
                  "h-7 shrink-0 rounded-lg border px-2 text-[11.5px] outline-none transition-colors",
                  districtFilter
                    ? "border-indigo-200 bg-indigo-50 text-indigo-700"
                    : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
                )}
              >
                <option value="">Any district</option>
                {districtFilter && !districts.includes(districtFilter) && <option value={districtFilter}>{districtFilter}</option>}
                {districts.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            )}

            {tags.length > 0 && (
              <>
                <Filter className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                {tags.map((tag) => (
                  <button key={tag.id} type="button" aria-pressed={activeTagId === tag.id}
                    onClick={() => setActiveTagId((prev) => prev === tag.id ? "" : tag.id)}
                    className={cn(
                      "shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors border",
                      activeTagId === tag.id
                        ? "bg-slate-800 text-white border-slate-800"
                        : "border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50",
                    )}
                    style={activeTagId !== tag.id ? { borderColor: tag.color + "40", color: readableTextColor(tag.color) } : {}}>
                    {tag.name}
                  </button>
                ))}
                {/* Leads nobody has tagged yet — the ones to sort next. */}
                <button type="button" aria-pressed={activeTagId === "__none"}
                  onClick={() => setActiveTagId((prev) => prev === "__none" ? "" : "__none")}
                  className={cn(
                    "shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                    activeTagId === "__none"
                      ? "border-slate-800 bg-slate-800 text-white"
                      : "border-dashed border-slate-300 text-slate-500 hover:bg-slate-50",
                  )}>
                  No tags
                </button>
              </>
            )}
          </div>

          <div className="hidden sm:flex items-center rounded-xl border border-slate-200 bg-slate-50 p-0.5 shrink-0">
            <button type="button" onClick={() => chooseView("tiles")} title="Tile view" aria-pressed={view === "tiles"}
              className={cn("flex h-7 w-7 items-center justify-center rounded-lg transition-colors",
                view === "tiles" ? "bg-white text-indigo-600 shadow-sm" : "text-slate-500 hover:text-slate-700")} aria-label="Tile view">
              <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button type="button" onClick={() => chooseView("table")} title="Table view" aria-pressed={view === "table"}
              className={cn("flex h-7 w-7 items-center justify-center rounded-lg transition-colors",
                view === "table" ? "bg-white text-indigo-600 shadow-sm" : "text-slate-500 hover:text-slate-700")} aria-label="Table view">
              <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Lead list */}
      <div className={cn(isLeadTab && view === "tiles" ? "p-4 sm:p-6" : "")} onClick={() => setMenuOpenId(null)}>

        {/* ── Follow-ups tab ── */}
        {tab === "follow_ups" && (
          loading ? (
            <table className="w-full text-[13px]">
              <thead><tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <th className="px-5 py-3 text-left">Follow-up</th>
                <th className="px-4 py-3 text-left">Status</th>
                <th className="px-4 py-3 text-left">Due</th>
                <th className="px-4 py-3 text-left hidden lg:table-cell">Assignee</th>
              </tr></thead>
              <tbody>{[...Array(6)].map((_, i) => <SkeletonRow key={i} cols={4} />)}</tbody>
            </table>
          ) : followUps.length === 0 ? (
            <EmptyState icon={<Bell className="h-8 w-8 text-amber-300" />} title="No follow-ups" desc="Follow-ups linked to leads will appear here"
              action={
                <button type="button" onClick={() => setFollowUpOpen(true)}
                  className="mt-5 flex items-center gap-1.5 rounded-xl bg-orange-500 px-5 py-2.5 text-[13px] font-semibold text-white hover:bg-orange-600 transition-colors">
                  <Plus className="h-4 w-4" aria-hidden="true" /> Create follow-up
                </button>
              } />
          ) : (
            <table className="w-full text-[13px]">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <th className="px-5 py-3 text-left">Follow-up</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-left">Due</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Assignee</th>
                </tr>
              </thead>
              <tbody>
                {followUps.map((fu, i) => (
                  <FollowUpRow key={fu.id} item={fu} index={i}
                    onNavigate={(id) => router.push(`/leads/${id}`)} />
                ))}
              </tbody>
            </table>
          )
        )}

        {/* ── Tasks tab ── */}
        {tab === "tasks" && (
          <MyTasksTab initialGroup={searchParams.get("group")} reloadKey={tasksReload} onCount={setTaskCount} />
        )}

        {/* What is ticked, and what can be done with it.
            Its own row above the list rather than a floating bar: it
            appears and disappears with the selection, and a bar that
            overlays the table covers the rows somebody is choosing
            between. */}
        {isLeadTab && selectedIds.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2">
            <span className="text-[12.5px] font-semibold text-indigo-700">
              {selectedIds.size} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-[11.5px] text-indigo-500 transition-colors hover:text-indigo-700"
            >
              Clear
            </button>

            <span className="mx-1 h-4 w-px bg-indigo-200" />

            <BulkButton
              disabled={bulkBusy}
              onClick={() => applyBulk({ assigned_to: userId }, "assigned to you")}
            >
              Assign to me
            </BulkButton>
            <BulkButton
              disabled={bulkBusy}
              onClick={() => applyBulk({ status: "follow_up" }, "moved to follow-up")}
            >
              Follow-up
            </BulkButton>
            <BulkButton
              disabled={bulkBusy}
              onClick={() => applyBulk({ status: "call_not_connected" }, "marked not connected")}
            >
              Not connected
            </BulkButton>
            {/* Won or lost, as the close dialog asks — reports count both. */}
            <BulkButton
              disabled={bulkBusy}
              onClick={() => setBulkCloseOpen(true)}
            >
              Close…
            </BulkButton>
            {canViewAllLeads && (
              <BulkButton
                disabled={bulkBusy}
                onClick={() => applyBulk({ assigned_to: null }, "returned to the pool")}
              >
                Return to pool
              </BulkButton>
            )}
            {canViewAllLeads && <BulkBranchSelect disabled={bulkBusy} onPick={(id, name) => void applyBulkBranch(id, name)} />}
            {canViewAllLeads && teamMembers.length > 0 && (
              <>
                <select
                  aria-label="Assign the selected leads to"
                  disabled={bulkBusy}
                  value=""
                  onChange={(e) => {
                    const v = e.target.value
                    if (!v) return
                    if (v === "__spread") void applyBulk({ spread: {}, also_assign_chat: bulkWithChats }, "shared out")
                    else {
                      const who = teamMembers.find((m) => m.user_id === v)
                      void applyBulk({ assigned_to: v, also_assign_chat: bulkWithChats }, `assigned to ${who?.full_name || who?.email || "them"}`)
                    }
                  }}
                  className="h-7 max-w-[11rem] rounded-md border border-indigo-200 bg-white px-1.5 text-[11.5px] text-slate-700"
                >
                  <option value="">Assign to…</option>
                  <option value="__spread">Share out in turn (agents &amp; supervisors)</option>
                  {teamMembers.map((m) => (
                    <option key={m.user_id} value={m.user_id}>{m.full_name || m.email}</option>
                  ))}
                </select>
                <label className="flex items-center gap-1 text-[11px] text-indigo-700">
                  <input type="checkbox" checked={bulkWithChats} onChange={(e) => setBulkWithChats(e.target.checked)} className="accent-indigo-600" />
                  with their chats
                </label>
              </>
            )}

            {/* One tag on or off the selected leads' people. Never a
                replace: tags other people added stay. */}
            {tags.length > 0 && (
              <select
                aria-label="Add or remove a tag on the selected leads"
                disabled={bulkBusy}
                value=""
                onChange={(e) => {
                  const [op, id] = e.target.value.split(":")
                  if ((op === "add" || op === "remove") && id) void applyBulkTag(op, id)
                }}
                className="h-7 max-w-[10rem] rounded-md border border-indigo-200 bg-white px-1.5 text-[11.5px] text-slate-700"
              >
                <option value="">Tag…</option>
                <optgroup label="Add tag">
                  {tags.map((t) => <option key={`a-${t.id}`} value={`add:${t.id}`}>{t.name}</option>)}
                </optgroup>
                <optgroup label="Remove tag">
                  {tags.map((t) => <option key={`r-${t.id}`} value={`remove:${t.id}`}>{t.name}</option>)}
                </optgroup>
              </select>
            )}

            {/* Answering the assistant, on the tab where its guesses
                collect. Both answers are counted — that is what makes
                the accuracy figure in Settings a measurement. */}
            {tab === "not_enquiry" && (
              <>
                <span className="mx-1 h-4 w-px bg-indigo-200" />
                <BulkButton disabled={bulkBusy} onClick={() => reviewFlagged("accepted")}>
                  Right — close them
                </BulkButton>
                <BulkButton disabled={bulkBusy} onClick={() => reviewFlagged("rejected")}>
                  Wrong — they are real
                </BulkButton>
              </>
            )}

            {bulkBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" aria-label="Working" />}
          </div>
        )}

        {tab === "to_review" && (
          <div className="mt-4 space-y-8">
            {/* Every decision the assistant made, whichever way it went.
                The new mechanism records one judgement per handover and
                shows the customer's own words beside it. */}
            <ToReview onReviewed={loadData} />

            {/* Suggestions made before that existed, still waiting for
                an answer. Kept on the same tab rather than orphaned on
                one that no longer exists: they drain away as they are
                answered, and nothing is lost in the meantime. */}
            <SuggestedLeads onReviewed={loadData} />
          </div>
        )}

        {tab === "funnel" && (
          <div className="mt-4">
            <ConversionFunnel />
          </div>
        )}

        {/* ── Lead tabs ── */}
        {isLeadTab && (
          loading ? (
            view === "tiles" ? (
              <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {[...Array(6)].map((_, i) => <SkeletonTile key={i} />)}
              </div>
            ) : (
              <table className="w-full text-[13px]">
                <thead><tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <th className="px-5 py-3 text-left">Lead</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-left hidden md:table-cell">Score</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Source</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Contact</th>
                  <th className="px-4 py-3 text-left hidden xl:table-cell">District</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Assignee</th>
                  <th className="px-4 py-3 text-left hidden xl:table-cell">Updated</th>
                  <th className="px-4 py-3" />
                </tr></thead>
                <tbody>{[...Array(8)].map((_, i) => <SkeletonRow key={i} />)}</tbody>
              </table>
            )
          ) : leads.length === 0 ? (
            hasFilters ? (
              <EmptyState
                icon={<Search className="h-8 w-8 text-indigo-300" aria-hidden="true" />}
                title="No leads match"
                desc="Nothing on this tab matches the search and filters. Clear them to see every lead here."
                action={
                  <button type="button" onClick={clearFilters}
                    className="mt-5 rounded-xl border border-slate-200 bg-white px-5 py-2.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50">
                    Clear filters
                  </button>
                }
              />
            ) : (
              <EmptyState
                icon={<TrendingUp className="h-8 w-8 text-indigo-300" aria-hidden="true" />}
                title="No leads here"
                desc={isFollowUpTab ? "Schedule a call back and it will appear here." : "Leads on this tab will appear here. You can also add one yourself."}
                action={
                  <button type="button" onClick={openCreate}
                    className={cn(
                      "mt-5 flex items-center gap-1.5 rounded-xl px-5 py-2.5 text-[13px] font-semibold transition-colors shadow-sm",
                      isFollowUpTab ? "bg-orange-600 text-white hover:bg-orange-700" : "bg-primary text-primary-foreground hover:bg-primary/90",
                    )}>
                    <Plus className="h-4 w-4" aria-hidden="true" /> {isFollowUpTab ? "Create follow-up" : "Create lead"}
                  </button>
                }
              />
            )
          ) : view === "tiles" ? (
            <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
              {leads.map((lead) => (
                <LeadTile key={lead.id} lead={lead} tab={effectiveTab} scoringMode={scoringMode} scoreLadder={scoreLadder}
                  menuOpenId={menuOpenId} sources={sourceOptions}
                  href={leadHref(lead.id)} picking={pickingId === lead.id}
                  onPick={handlePick}
                  onMenuToggle={(id) => setMenuOpenId((prev) => prev === id ? null : id)}
                  onDelete={(id) => void handleDelete(id)}
                  onHide={handleHide}
                  onAddToPipeline={(l) => setPipelineLead(l)}
                />
              ))}
            </div>
          ) : (
            <table className="w-full text-[13px]">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <th className="w-10 pl-5 pr-0 py-3 text-left">
                    <input
                      type="checkbox"
                      checked={allOnPageSelected}
                      onChange={toggleSelectAll}
                      aria-label="Select all leads shown"
                      className="h-3.5 w-3.5 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-400"
                    />
                  </th>
                  <th className="px-5 py-3 text-left">Lead</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-left hidden md:table-cell">Score</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Source</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Contact</th>
                  <th className="px-4 py-3 text-left hidden xl:table-cell">District</th>
                  <th className="px-4 py-3 text-left hidden lg:table-cell">Assignee</th>
                  <th className="px-4 py-3 text-left hidden xl:table-cell">Updated</th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {leads.map((lead, i) => (
                  <LeadRow key={lead.id} lead={lead} index={i} tab={effectiveTab} scoringMode={scoringMode} scoreLadder={scoreLadder}
                    menuOpenId={menuOpenId} sources={sourceOptions}
                    selected={selectedIds.has(lead.id)}
                    onToggleSelect={toggleSelect}
                    sla={sla}
                    href={leadHref(lead.id)} picking={pickingId === lead.id}
                    onPick={handlePick}
                    onOpen={(id) => router.push(leadHref(id))}
                    onMenuToggle={(id) => setMenuOpenId((prev) => prev === id ? null : id)}
                    onDelete={(id) => void handleDelete(id)}
                    onHide={handleHide}
                    onAddToPipeline={(l) => setPipelineLead(l)}
                  />
                ))}
              </tbody>
            </table>
          )
        )}

        {/* More than one page: the rest is a click away, never out of reach. */}
        {isLeadTab && !loading && leads.length > 0 && (
          <div className={cn("flex flex-col items-center gap-2 py-6", view === "table" && "px-4")}>
            <p className="text-[12px] text-slate-500 tabular-nums">Showing {leads.length} of {Math.max(total, leads.length)}</p>
            {leads.length < total && (
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-5 py-2 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
                {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {loadingMore ? "Loading…" : `Show ${Math.min(PAGE_SIZE, total - leads.length)} more`}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Mounted only while open, so it starts empty every time. */}
      {bulkCloseOpen && <BulkCloseDialog
        open={bulkCloseOpen}
        count={selectedIds.size}
        busy={bulkBusy}
        onCancel={() => setBulkCloseOpen(false)}
        onConfirm={async (outcome, reason) => {
          await applyBulk({ status: "closed", outcome, ...(outcome === "lost" && reason ? { lost_reason: reason } : {}) }, `closed as ${outcome}`)
          setBulkCloseOpen(false)
        }}
      />}

      <DuplicateMergeDialog
        open={duplicatesOpen}
        onClose={() => setDuplicatesOpen(false)}
        onMerged={() => { void loadData(); void countDuplicates() }}
      />

      <NewFollowUpDialog
        open={followUpOpen}
        onClose={() => setFollowUpOpen(false)}
        onSaved={loadData}
      />

      <CreateLeadDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onSaved={loadData}
        scoringMode={scoringMode}
        scoreOptions={scoreOptions}
        sourceOptions={sourceOptions}
        districts={districts}
      />

      {pipelineLead && (
        <AddToPipelineModal lead={pipelineLead} onClose={() => setPipelineLead(null)} />
      )}
    </div>
  )
}

// ---- Close in bulk: won or lost ----

function BulkCloseDialog({ open, count, busy, onCancel, onConfirm }: {
  open: boolean; count: number; busy: boolean
  onCancel: () => void
  onConfirm: (outcome: "won" | "lost", reason: string) => Promise<void>
}) {
  const [outcome, setOutcome] = useState<"won" | "lost" | "">("")
  const [reason, setReason] = useState("")
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onCancel() }}>
      <DialogContent className="bg-white sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-semibold text-slate-900">Close {count} lead{count === 1 ? "" : "s"}</DialogTitle>
          <DialogDescription className="text-[12.5px] text-slate-500">How did they end? Reports count wins and losses.</DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Outcome" className="grid grid-cols-2 gap-2">
          {(["won", "lost"] as const).map((o) => (
            <label key={o} className={cn("flex cursor-pointer items-center gap-2 rounded-xl border-2 px-3 py-2.5 text-[13px] font-semibold transition-colors",
              outcome === o ? (o === "won" ? "border-emerald-500 bg-emerald-50 text-emerald-800" : "border-rose-400 bg-rose-50 text-rose-800") : "border-slate-200 text-slate-600 hover:bg-slate-50")}>
              <input type="radio" name="bulk-outcome" value={o} checked={outcome === o} onChange={() => setOutcome(o)} className={o === "won" ? "accent-emerald-600" : "accent-rose-600"} />
              {o === "won" ? "Won" : "Lost"}
            </label>
          ))}
        </div>
        {outcome === "lost" && (
          <div className="space-y-1.5">
            <label htmlFor="bulk-lost-reason" className="block text-[12px] font-medium text-slate-600">Why (optional)</label>
            <input id="bulk-lost-reason" name="bulk-lost-reason" autoComplete="off" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Went elsewhere"
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-900 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100" />
          </div>
        )}
        <DialogFooter>
          <button type="button" onClick={onCancel} disabled={busy}
            className="rounded-lg border border-slate-200 px-4 py-2 text-[13px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={() => outcome && void onConfirm(outcome, reason.trim())} disabled={!outcome || busy}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {outcome ? `Close as ${outcome}` : "Choose won or lost"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---- Add to pipeline ----

interface PipelineOption { id: string; name: string; stages: { id: string; name: string }[] }

function AddToPipelineModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const [pipelines, setPipelines] = useState<PipelineOption[]>([])
  const [selectedPipelineId, setSelectedPipelineId] = useState("")
  const [selectedStageId, setSelectedStageId] = useState("")
  const [title, setTitle] = useState(lead.title)
  const [value, setValue] = useState("")
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const d = await apiFetch("/api/pipelines").then((r) => r.json())
      const list: PipelineOption[] = Array.isArray(d?.pipelines)
        ? d.pipelines.map((p: PipelineOption) => ({ ...p, stages: Array.isArray(p.stages) ? p.stages : [] }))
        : []
      setPipelines(list)
      if (list.length > 0) {
        setSelectedPipelineId(list[0].id)
        setSelectedStageId(list[0].stages[0]?.id ?? "")
      }
    } catch (err) {
      console.error("[leads] pipelines failed:", err)
      setLoadError(errorText(err, "Could not load the pipelines."))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const selectedPipeline = pipelines.find((p) => p.id === selectedPipelineId)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return
    if (!selectedPipelineId || !selectedStageId) { toast.error("Choose a pipeline and a stage."); return }
    const amount = value.trim() === "" ? 0 : Number(value)
    if (!Number.isFinite(amount) || amount < 0) { toast.error("The deal value must be 0 or more."); return }
    setSaving(true)
    try {
      await apiFetch("/api/deals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline_id: selectedPipelineId,
          stage_id:    selectedStageId,
          lead_id:     lead.id,
          contact_id:  lead.contact?.id ?? null,
          title:       title.trim() || lead.title,
          value:       amount,
        }),
      })
      toast.success("Deal added to the pipeline")
      onClose()
    } catch (err) {
      console.error("[leads] add to pipeline failed:", err)
      toast.error(errorText(err, "Could not add it to the pipeline."))
    } finally {
      setSaving(false)
    }
  }

  const FIELD = "w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[13px] text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-400"
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !saving) onClose() }}>
      <DialogContent className="bg-white sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-[15px] font-bold text-slate-900">Add to pipeline</DialogTitle>
          <DialogDescription className="truncate text-[12px] text-slate-500" title={lead.title}>{lead.title}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-10" aria-busy="true" aria-label="Loading pipelines">
            <Loader2 className="h-6 w-6 animate-spin text-indigo-500" aria-hidden="true" />
          </div>
        ) : loadError ? (
          <div role="alert" className="space-y-3 py-4 text-center">
            <p className="text-[13px] text-slate-600">{loadError}</p>
            <button type="button" onClick={() => void load()} className="rounded-lg border border-slate-200 px-4 py-2 text-[13px] font-medium text-slate-700 hover:bg-slate-50">Try again</button>
          </div>
        ) : pipelines.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-slate-500">
            No pipelines yet.{" "}
            <Link href="/pipelines" className="font-medium text-indigo-700 hover:underline">Create one first</Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="deal-title" className="mb-1 block text-[12px] font-semibold text-slate-600">Deal title</label>
              <input id="deal-title" name="deal-title" autoComplete="off" maxLength={200}
                value={title} onChange={(e) => setTitle(e.target.value)} required className={FIELD} />
            </div>
            <div className="grid grid-cols-1 gap-3 xs:grid-cols-2">
              <div>
                <label htmlFor="deal-pipeline" className="mb-1 block text-[12px] font-semibold text-slate-600">Pipeline</label>
                <select id="deal-pipeline" value={selectedPipelineId}
                  onChange={(e) => {
                    setSelectedPipelineId(e.target.value)
                    const p = pipelines.find((x) => x.id === e.target.value)
                    setSelectedStageId(p?.stages[0]?.id ?? "")
                  }}
                  className={FIELD}>
                  {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="deal-stage" className="mb-1 block text-[12px] font-semibold text-slate-600">Stage</label>
                <select id="deal-stage" value={selectedStageId} onChange={(e) => setSelectedStageId(e.target.value)} className={FIELD}>
                  {(selectedPipeline?.stages ?? []).map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="deal-value" className="mb-1 block text-[12px] font-semibold text-slate-600">Deal value (optional)</label>
              <input id="deal-value" name="deal-value" autoComplete="off" type="number" inputMode="decimal" min="0" step="any"
                value={value} onChange={(e) => setValue(e.target.value)} placeholder="0" className={cn(FIELD, "tabular-nums placeholder:text-slate-400")} />
            </div>
            <DialogFooter>
              <button type="button" onClick={onClose} disabled={saving}
                className="rounded-xl border border-slate-200 px-4 py-2 text-[13px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50">
                Cancel
              </button>
              <button type="submit" disabled={saving}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60">
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Add to pipeline
              </button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

function EmptyState({ icon, title, desc, action }: {
  icon: React.ReactNode; title: string; desc: string; action?: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-slate-50 mb-4" aria-hidden="true">{icon}</div>
      <p className="text-[15px] font-semibold text-slate-700">{title}</p>
      <p className="mt-1 max-w-sm px-4 text-[13px] text-slate-500">{desc}</p>
      {action}
    </div>
  )
}

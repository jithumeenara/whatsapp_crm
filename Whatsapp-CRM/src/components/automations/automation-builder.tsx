"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { apiFetch } from "@/lib/api-fetch"
import { toast } from "sonner"
import {
  ArrowLeft,
  ChevronDown,
  Plus,
  Trash2,
  GripVertical,
  MessageSquare,
  FileText,
  Tag,
  TagIcon,
  UserCheck,
  PencilLine,
  Hourglass,
  GitBranch,
  Webhook,
  CircleSlash,
  Zap,
  Loader2,
  ArrowDown,
  ArrowUp,
  ShoppingBag,
  UserPlus,
  UserCheck as FollowIcon,
  Shuffle,
  Timer,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type {
  AccountMember,
  AutomationStepType,
  AutomationTriggerType,
  KeywordMatchTriggerConfig,
  MessageTemplate,
  Tag as TagRecord,
} from "@/types"
import { cn } from "@/lib/utils"
import {
  normalizeTimeBasedConfig,
  parseCron,
  type TimeBasedAudience,
  type TimeBasedSchedule,
} from "@/lib/automations/time-based-config"
import {
  AB_BRANCH_KEYS,
  AB_LABEL_MAX,
  AB_MAX_VARIANTS,
  AB_MIN_VARIANTS,
  abSplitProblem,
  readVariantsLenient,
} from "@/lib/automations/ab-split"
import {
  WAIT_OUTCOMES,
  WAIT_OUTCOME_HINTS,
  WAIT_OUTCOME_LABELS,
  readWaitOutcomes,
  waitOutcomeProblem,
  type WaitOutcome,
} from "@/lib/automations/wait-outcome-config"
import { MATCH_MODE_LABELS, type MatchMode } from "@/lib/leads/keyword-match"

// ------------------------------------------------------------
// Types (builder-local — mirror the flattened rows we POST)
// ------------------------------------------------------------

export interface BuilderStep {
  /** Client id; the API assigns real UUIDs server-side. */
  cid: string
  step_type: AutomationStepType
  step_config: Record<string, unknown>
  /** Condition: yes / no. A/B split: v0 .. v3, one per variant. */
  branches?: Record<string, BuilderStep[]>
}

export interface BuilderInitial {
  id?: string
  name: string
  description: string
  trigger_type: AutomationTriggerType
  trigger_config: Record<string, unknown>
  is_active: boolean
  steps: BuilderStep[]
}

// ------------------------------------------------------------
// Step metadata — one source of truth for icon + label + border color
// ------------------------------------------------------------

interface StepMeta {
  label: string
  icon: typeof Zap
  /** Left-border accent color per spec. */
  border: string
}

const STEP_META: Record<AutomationStepType, StepMeta> = {
  send_message: { label: "Send Message", icon: MessageSquare, border: "border-l-primary" },
  send_template: { label: "Send Template", icon: FileText, border: "border-l-primary" },
  add_tag: { label: "Add Tag", icon: Tag, border: "border-l-primary" },
  remove_tag: { label: "Remove Tag", icon: TagIcon, border: "border-l-primary" },
  assign_conversation: { label: "Assign Conversation", icon: UserCheck, border: "border-l-primary" },
  update_contact_field: { label: "Update Contact Field", icon: PencilLine, border: "border-l-primary" },
  wait: { label: "Wait", icon: Hourglass, border: "border-l-slate-500" },
  condition: { label: "Condition (If/Else)", icon: GitBranch, border: "border-l-amber-500" },
  send_webhook: { label: "Send Webhook", icon: Webhook, border: "border-l-primary" },
  close_conversation: { label: "Close Conversation", icon: CircleSlash, border: "border-l-primary" },
  send_catalog_item: { label: "Send Catalog Item", icon: ShoppingBag, border: "border-l-primary" },
  create_lead: { label: "Create Lead", icon: UserPlus, border: "border-l-violet-500" },
  follow_gate: { label: "Follow gate (comment → follow → link)", icon: FollowIcon, border: "border-l-pink-500" },
  ab_split: { label: "A/B split", icon: Shuffle, border: "border-l-amber-500" },
  wait_outcome: { label: "Wait for outcome", icon: Timer, border: "border-l-amber-500" },
}

const ADDABLE_STEPS: AutomationStepType[] = [
  "send_message",
  "send_template",
  "add_tag",
  "remove_tag",
  "assign_conversation",
  "update_contact_field",
  "wait",
  "wait_outcome",
  "condition",
  "ab_split",
  "send_webhook",
  "close_conversation",
  "send_catalog_item",
  "create_lead",
  "follow_gate",
]

const TRIGGER_OPTIONS: { value: AutomationTriggerType; label: string; hint: string }[] = [
  { value: "new_message_received", label: "New Message Received", hint: "Any incoming message" },
  {
    value: "first_inbound_message",
    label: "First Message from Contact",
    hint: "First time this contact ever messages you (works for manually-added contacts too)",
  },
  { value: "keyword_match", label: "Keyword Match", hint: "Message contains specific keyword(s)" },
  { value: "new_contact_created", label: "New Contact Created", hint: "When a contact is auto-created from an incoming message" },
  { value: "conversation_assigned", label: "Conversation Assigned", hint: "When assigned to an agent" },
  { value: "tag_added", label: "Tag Added", hint: "When a tag is added to a contact" },
  { value: "tag_removed", label: "Tag Removed", hint: "When a tag is taken off a contact" },
  { value: "time_based", label: "Time-Based", hint: "On a recurring schedule" },
  {
    value: "comment_keyword_match",
    label: "Comment keyword (Instagram / Facebook)",
    hint: "Someone comments a keyword on your Instagram or Facebook post. A \"Send message\" step replies to them privately (once per comment, at most one automatic reply per person a day).",
  },
]

function blankBranches(type: AutomationStepType): Record<string, BuilderStep[]> | undefined {
  if (type === "condition" || type === "wait_outcome") return { yes: [], no: [] }
  if (type === "ab_split") return { v0: [], v1: [] }
  return undefined
}

function cid(): string {
  return (
    "c_" +
    (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36))
  )
}

function blankConfig(type: AutomationStepType): Record<string, unknown> {
  switch (type) {
    case "send_message":
      return { text: "" }
    case "send_template":
      return { template_name: "", language: "en_US" }
    case "add_tag":
    case "remove_tag":
      return { tag_id: "" }
    case "assign_conversation":
      return { mode: "round_robin" }
    case "update_contact_field":
      return { field: "name", value: "" }
    case "wait":
      return { amount: 1, unit: "hours" }
    case "condition":
      return { subject: "tag_presence", operand: "", value: "" }
    case "wait_outcome":
      return { outcomes: ["replied"], amount: 1, unit: "days" }
    case "ab_split":
      return { variants: [{ label: "A", weight: 50 }, { label: "B", weight: 50 }], seed: crypto.randomUUID() }
    case "send_webhook":
      return { url: "", headers: {}, body_template: "" }
    case "close_conversation":
      return {}
    case "send_catalog_item":
      return { catalog_id: "", retailer_id: "" }
    case "create_lead":
      // Whole-word matching and no keywords: files a lead for whatever
      // reached this step, which is what somebody adding it under an
      // existing keyword trigger means.
      return { match_mode: "word", keywords: [], skip_if_open_lead: true, assign_to: "pool" }
    case "follow_gate":
      return {
        card_text: "",
        button_label: "Send me the link",
        not_following_text: "Please follow us first, then tap the button below.",
        recheck_label: "I followed",
        content: { kind: "link", url: "" },
        require_follow: true,
        expire_hours: 24,
      }
    default:
      return {}
  }
}

// What the builder knows about the automation being edited (follow gate
// step: only valid under a comment trigger, and shows its own numbers).
const BuilderInfoContext = createContext<{ triggerType: AutomationTriggerType | null; automationId: string | null }>({
  triggerType: null,
  automationId: null,
})

// ------------------------------------------------------------
// Account resources (tags, members, approved templates)
//
// Loaded once at the builder root and shared via context so the
// tag / agent / template pickers below can offer existing resources
// by name instead of asking the user to paste raw UUIDs. Every picker
// falls back to a raw input when its list is empty (fresh account or
// an older deployment), so an automation is always authorable.
// ------------------------------------------------------------

interface CatalogProductOption {
  id: string
  catalog_id: string
  retailer_id: string
  name: string
  image_url: string | null
}

type TagsState = "loading" | "ready" | "error"

interface AutomationResources {
  tags: TagRecord[]
  tagsState: TagsState
  reloadTags: () => Promise<void>
  members: AccountMember[]
  templates: MessageTemplate[]
  products: CatalogProductOption[]
}

const ResourcesContext = createContext<AutomationResources>({
  tags: [],
  tagsState: "loading",
  reloadTags: async () => {},
  members: [],
  templates: [],
  products: [],
})

function useResources(): AutomationResources {
  return useContext(ResourcesContext)
}

/** The account's tags, or null when they could not be loaded. */
async function fetchTags(): Promise<TagRecord[] | null> {
  try {
    const res = await apiFetch("/api/tags", { cache: "no-store" })
    const json = (await res.json()) as { tags?: TagRecord[] | null }
    return Array.isArray(json.tags) ? json.tags : []
  } catch (err) {
    console.error("[automation builder] tags failed:", err)
    return null
  }
}

function ResourcesProvider({ children }: { children: ReactNode }) {
  const [tags, setTags] = useState<TagRecord[]>([])
  const [members, setMembers] = useState<AccountMember[]>([])
  const [templates, setTemplates] = useState<MessageTemplate[]>([])
  const [products, setProducts] = useState<CatalogProductOption[]>([])

  const [tagsState, setTagsState] = useState<TagsState>("loading")

  // Tags load on their own: a failing templates call must never leave the
  // tag pickers empty.
  const showTags = useCallback((list: TagRecord[] | null) => {
    if (list) setTags(list)
    setTagsState(list ? "ready" : "error")
  }, [])
  const reloadTags = useCallback(async () => {
    setTagsState("loading")
    showTags(await fetchTags())
  }, [showTags])

  useEffect(() => {
    let cancelled = false

    void fetchTags().then((list) => {
      if (!cancelled) showTags(list)
    })

    void (async () => {
      try {
        const res = await apiFetch("/api/whatsapp/templates?status=APPROVED", { cache: "no-store" })
        const json = (await res.json()) as { templates?: MessageTemplate[] | null }
        if (!cancelled) setTemplates(Array.isArray(json.templates) ? json.templates : [])
      } catch (err) {
        console.error("[automation builder] templates failed:", err)
      }
    })()

    // Catalog products — absent (empty array) on accounts with no
    // connected Catalog, in which case send_catalog_item's picker falls
    // back to a raw catalog_id/retailer_id input pair.
    void (async () => {
      try {
        const res = await fetch("/api/catalog/products", { cache: "no-store" })
        if (!res.ok) return
        const json = (await res.json()) as { products?: CatalogProductOption[] }
        if (!cancelled) setProducts(json.products ?? [])
      } catch {
        // Catalog not connected — caller falls back to raw input.
      }
    })()

    // Members go through the API so we inherit its email-visibility
    // rules (agents/viewers don't see emails). Unreachable on older
    // deployments → pickers fall back to a raw agent-id input.
    void (async () => {
      try {
        const res = await fetch("/api/account/members", { cache: "no-store" })
        if (!res.ok) return
        const json = (await res.json()) as { members?: AccountMember[] }
        if (!cancelled) setMembers(json.members ?? [])
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })()

    return () => {
      cancelled = true
    }
  }, [showTags])

  return (
    <ResourcesContext.Provider value={{ tags, tagsState, reloadTags, members, templates, products }}>
      {children}
    </ResourcesContext.Provider>
  )
}

const SELECT_CLASS =
  "w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800 focus:border-primary focus:outline-none"

/** Tag dropdown by name + color, storing the tag's id. Never a raw id box:
 *  while loading, with no tags, or on a failed load it says so instead. */
function TagSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  const { tags, tagsState, reloadTags } = useResources()
  if (tagsState === "loading" && tags.length === 0) {
    return <p className="py-1.5 text-sm text-slate-500" aria-live="polite">Loading tags…</p>
  }
  if (tagsState === "error" && tags.length === 0) {
    return (
      <p className="py-1.5 text-sm text-rose-600" role="alert">
        Could not load your tags.{" "}
        <button type="button" onClick={() => void reloadTags()} className="font-medium underline underline-offset-2">
          Try again
        </button>
      </p>
    )
  }
  if (tags.length === 0) {
    return (
      <p className="py-1.5 text-sm text-slate-500">
        No tags yet.{" "}
        <Link href="/settings?tab=contact" className="font-medium text-primary underline underline-offset-2">
          Create one in Settings → Contact → Tags
        </Link>
      </p>
    )
  }
  const selected = tags.find((t) => t.id === value)
  return (
    <div className="flex items-center gap-2">
      <span
        className="h-3 w-3 shrink-0 rounded-full border border-slate-200"
        style={{ backgroundColor: selected?.color ?? "transparent" }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">Select a tag…</option>
        {tags.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
        {/* Preserve a saved tag that's since been deleted so editing an
            existing automation doesn't silently drop it. */}
        {value && !selected && (
          <option value={value}>{value} (unknown tag)</option>
        )}
      </select>
    </div>
  )
}

/** Catalog product dropdown by name (with a thumbnail), storing both the
 *  product's catalog_id and retailer_id. Falls back to a raw pair of
 *  inputs when no catalog is connected yet, so send_catalog_item stays
 *  authorable even before Settings > Catalog has been set up. */
function CatalogProductSelect({
  value,
  onChange,
}: {
  value: { catalog_id: string; retailer_id: string }
  onChange: (v: { catalog_id: string; retailer_id: string }) => void
}) {
  const { products } = useResources()
  if (products.length === 0) {
    return (
      <div className="space-y-2">
        <p className="text-[11px] text-slate-400">
          No connected catalog found — enter the IDs directly, or connect one in Settings &gt; Catalog first.
        </p>
        <Input
          placeholder="Catalog ID"
          value={value.catalog_id}
          onChange={(e) => onChange({ ...value, catalog_id: e.target.value })}
          className="bg-slate-100 text-slate-800"
        />
        <Input
          placeholder="Product retailer ID"
          value={value.retailer_id}
          onChange={(e) => onChange({ ...value, retailer_id: e.target.value })}
          className="bg-slate-100 text-slate-800"
        />
      </div>
    )
  }
  const selected = products.find((p) => p.retailer_id === value.retailer_id)
  return (
    <div className="flex items-center gap-2">
      {selected?.image_url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={selected.image_url} alt="" className="h-7 w-7 shrink-0 rounded object-cover" />
      ) : (
        <ShoppingBag className="h-4 w-4 shrink-0 text-slate-400" />
      )}
      <select
        value={value.retailer_id}
        onChange={(e) => {
          const product = products.find((p) => p.retailer_id === e.target.value)
          onChange({ catalog_id: product?.catalog_id ?? "", retailer_id: e.target.value })
        }}
        className={SELECT_CLASS}
      >
        <option value="">Select a product…</option>
        {products.map((p) => (
          <option key={p.id} value={p.retailer_id}>
            {p.name}
          </option>
        ))}
        {value.retailer_id && !selected && (
          <option value={value.retailer_id}>{value.retailer_id} (unknown product)</option>
        )}
      </select>
    </div>
  )
}

/** Agent dropdown by name, storing the member's user_id. Falls back to
 *  a raw id input when the member list is unavailable. */
function AgentSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  const { members } = useResources()
  if (members.length === 0) {
    return (
      <Input
        placeholder="Agent id"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-slate-100 text-slate-800"
      />
    )
  }
  const selected = members.find((m) => m.user_id === value)
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">Select an agent…</option>
      {members.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email || m.user_id}
        </option>
      ))}
      {value && !selected && (
        <option value={value}>{value} (unknown agent)</option>
      )}
    </select>
  )
}

/** Who takes turns. Nobody ticked = every agent and supervisor. */
function TeamPicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const { members } = useResources()
  if (members.length === 0) return <p className="text-[11px] text-slate-400">Everyone with an agent or supervisor role.</p>
  return (
    <div className="space-y-1">
      <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-slate-200 bg-white p-2">
        {members.map((m) => {
          const on = value.includes(m.user_id)
          return (
            <label key={m.user_id} className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(on ? value.filter((v) => v !== m.user_id) : [...value, m.user_id])}
                className="accent-violet-600"
              />
              {m.full_name || m.email || m.user_id}
            </label>
          )
        })}
      </div>
      <p className="text-[11px] text-slate-400">
        {value.length === 0 ? 'Nobody ticked: every agent and supervisor takes a turn.' : `${value.length} ${value.length === 1 ? 'person' : 'people'} take turns.`}{' '}
        Only people signed in and within their working hours get one; if nobody is, it waits unassigned and the reason is recorded.
      </p>
    </div>
  )
}

/** Template dropdown showing approved templates by name + language,
 *  storing both template_name and language. Falls back to manual name +
 *  language inputs when no approved templates are synced yet. */
function SendTemplateFields({
  templateName,
  language,
  onChange,
}: {
  templateName: string
  language: string
  onChange: (patch: { template_name: string; language: string }) => void
}) {
  const { templates } = useResources()

  // Templates are a WhatsApp Business API concept — there's no equivalent
  // on SMS/Email/RCS. Automations aren't scoped to one channel at build
  // time (unlike Flows), so this step can be reached by a contact on any
  // channel; when it is, it fails cleanly with a logged error rather than
  // silently misrouting (see engineSendTemplate in automations/meta-send.ts).
  // This note just sets that expectation up front.
  const whatsappOnlyNote = (
    <p className="mb-2 rounded-md bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-700">
      WhatsApp only — has no effect if this automation runs for an SMS, Email, or RCS contact.
    </p>
  )

  if (templates.length === 0) {
    return (
      <>
        {whatsappOnlyNote}
        <FieldBlock label="Template name">
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language })
            }
            className="bg-slate-100 text-slate-800"
          />
        </FieldBlock>
        <FieldBlock label="Language">
          <Input
            value={language}
            onChange={(e) =>
              onChange({ template_name: templateName, language: e.target.value })
            }
            className="bg-slate-100 text-slate-800"
          />
        </FieldBlock>
      </>
    )
  }

  // Encode name + language in the option value so two templates that
  // share a name across languages stay distinct.
  const toValue = (name: string, lang: string) => `${name}::${lang}`
  const current = templateName ? toValue(templateName, language) : ""
  const hasMatch = templates.some(
    (t) => toValue(t.name, t.language ?? "en_US") === current,
  )

  return (
    <>
      {whatsappOnlyNote}
      <FieldBlock label="Template">
      <select
        value={current}
        onChange={(e) => {
          const [name, lang] = e.target.value.split("::")
          onChange({ template_name: name ?? "", language: lang ?? "" })
        }}
        className={SELECT_CLASS}
      >
        <option value="">Select a template…</option>
        {templates.map((t) => {
          const lang = t.language ?? "en_US"
          return (
            <option key={t.id} value={toValue(t.name, lang)}>
              {t.name} ({lang})
            </option>
          )
        })}
        {current && !hasMatch && (
          <option value={current}>
            {templateName} ({language || "unknown"}) — not in approved list
          </option>
        )}
      </select>
      </FieldBlock>
    </>
  )
}

// ------------------------------------------------------------
// Main builder component
// ------------------------------------------------------------

export function AutomationBuilder({ initial }: { initial: BuilderInitial }) {
  const router = useRouter()
  const isEditing = !!initial.id
  const [state, setState] = useState<BuilderInitial>(initial)
  const [saving, setSaving] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  function patchTop<K extends keyof BuilderInitial>(key: K, value: BuilderInitial[K]) {
    setState((s) => ({ ...s, [key]: value }))
  }

  // --- Step tree mutations (immutable) ---

  function updateStep(path: StepPath, updater: (s: BuilderStep) => BuilderStep) {
    setState((s) => ({ ...s, steps: mapAtPath(s.steps, path, updater) }))
  }

  function addStepAt(parent: ParentScope, index: number, type: AutomationStepType) {
    const node: BuilderStep = {
      cid: cid(),
      step_type: type,
      step_config: blankConfig(type),
      branches: blankBranches(type),
    }
    setState((s) => ({ ...s, steps: insertAt(s.steps, parent, index, node) }))
    setExpandedId(node.cid)
  }

  function deleteStepAt(path: StepPath) {
    setState((s) => ({ ...s, steps: removeAt(s.steps, path) }))
  }

  function moveStepAt(path: StepPath, direction: -1 | 1) {
    setState((s) => ({ ...s, steps: moveAt(s.steps, path, direction) }))
  }

  async function save() {
    setSaving(true)
    try {
      const payload = {
        name: state.name || "Untitled automation",
        description: state.description || null,
        trigger_type: state.trigger_type,
        trigger_config: state.trigger_config,
        is_active: state.is_active,
        steps: toApiSteps(state.steps),
      }

      const res = isEditing
        ? await fetch(`/api/automations/${initial.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          })
        : await fetch(`/api/automations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          })

      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        // If the server blocked activation with validation issues,
        // surface the first concrete problem so the user can fix it
        // without opening DevTools for the full array.
        const firstIssue: { path?: string; message?: string } | undefined =
          body?.issues?.[0]
        if (firstIssue?.message) {
          toast.error(firstIssue.message, {
            description: firstIssue.path ? `at ${firstIssue.path}` : undefined,
          })
        } else {
          toast.error(body?.error ?? "Save failed")
        }
        return
      }
      toast.success(isEditing ? "Automation saved" : "Automation created")
      const cancelled = Number(body?.cancelled_waiting) || 0
      if (cancelled > 0) {
        toast.message(
          `${cancelled} ${cancelled === 1 ? "person was" : "people were"} partway through the old steps (waiting). Those runs were stopped so nobody gets the wrong message.`,
          { duration: 10000 },
        )
      }
      if (!isEditing && body?.automation?.id) {
        router.replace(`/automations/${body.automation.id}/edit`)
      }
    } catch (err) {
      console.error("[automation-builder] save failed:", err)
      toast.error("Could not reach the server. Check your connection and try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 flex flex-col bg-white">
      {/* Top bar. At sub-sm widths the "Active" label is hidden and the
          switch moves to the right of the save button, so the name input
          gets maximum width. */}
      <header className="flex flex-shrink-0 items-center gap-2 border-b border-slate-200 bg-white/80 px-3 py-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => router.push("/automations")}
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800"
          aria-label="Back to automations"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <input autoComplete="off"
          value={state.name}
          onChange={(e) => patchTop("name", e.target.value)}
          placeholder="Untitled automation"
          className="min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-sm font-semibold text-slate-800 placeholder:text-slate-500 focus:bg-slate-100 focus:outline-none sm:text-base"
        />
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <span className="hidden sm:inline">Active</span>
          <Switch
            checked={state.is_active}
            onCheckedChange={(v) => patchTop("is_active", !!v)}
            aria-label="Active"
          />
        </div>
        <Button
          onClick={save}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {isEditing ? "Save" : "Save Draft"}
        </Button>
      </header>

      {/* Canvas */}
      <div className="relative flex-1 overflow-y-auto">
        <div className="absolute inset-0 bg-[radial-gradient(circle,#1e293b_1px,transparent_1px)] [background-size:20px_20px] pointer-events-none" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-0 px-4 py-10">
          <ResourcesProvider>
           <BuilderInfoContext.Provider value={{ triggerType: state.trigger_type, automationId: initial.id ?? null }}>
            <TriggerCard
              type={state.trigger_type}
              config={state.trigger_config}
              onTypeChange={(t) => patchTop("trigger_type", t)}
              onConfigChange={(c) => patchTop("trigger_config", c)}
            />
            <StepList
              steps={state.steps}
              parentPath={[]}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              updateStep={updateStep}
              addStepAt={addStepAt}
              deleteStepAt={deleteStepAt}
              moveStepAt={moveStepAt}
            />
           </BuilderInfoContext.Provider>
          </ResourcesProvider>
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------
// Trigger card
// ------------------------------------------------------------

function TriggerCard({
  type,
  config,
  onTypeChange,
  onConfigChange,
}: {
  type: AutomationTriggerType
  config: Record<string, unknown>
  onTypeChange: (t: AutomationTriggerType) => void
  onConfigChange: (c: Record<string, unknown>) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    // Card width: full on mobile, fixed 320px on sm+. The canvas wrapper
    // (max-w-2xl + px-4) keeps this tidy on tablet/desktop.
    <div className="z-10 w-full max-w-[320px] sm:w-80">
      <div className="rounded-lg border border-slate-200 border-l-4 border-l-blue-500 bg-white shadow-lg">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-4 py-3 text-left"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-500/10 text-blue-400">
            <Zap className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] uppercase tracking-wide text-blue-300">Trigger</div>
            <div className="truncate text-sm font-medium text-slate-800">
              {TRIGGER_OPTIONS.find((o) => o.value === type)?.label ?? type}
            </div>
          </div>
          <ChevronDown
            className={cn("h-4 w-4 text-slate-500 transition-transform", open && "rotate-180")}
          />
        </button>
        {open && (
          <div className="space-y-3 border-t border-slate-200 px-4 py-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-500">
                Trigger type
              </label>
              <select
                value={type}
                onChange={(e) => onTypeChange(e.target.value as AutomationTriggerType)}
                className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800 focus:border-primary focus:outline-none"
              >
                {TRIGGER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-slate-500">
                {TRIGGER_OPTIONS.find((o) => o.value === type)?.hint}
              </p>
            </div>
            {(type === "keyword_match" || type === "comment_keyword_match") && (
              <KeywordMatchConfig
                config={config as unknown as KeywordMatchTriggerConfig}
                onChange={onConfigChange}
              />
            )}
            {type === "comment_keyword_match" && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11.5px] text-amber-800">
                <span>
                  A <strong>Send message</strong> step goes to the commenter as a private reply (Meta allows one per
                  comment, within 7 days). You can switch this on once Meta delivers comments to this workspace — your
                  Meta app needs comment access approved.
                </span>
              </div>
            )}
            {(type === "tag_added" || type === "tag_removed") && (
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-500">
                  Tag
                </label>
                <TagSelect
                  value={(config.tag_id as string) ?? ""}
                  onChange={(v) => onConfigChange({ ...config, tag_id: v })}
                />
              </div>
            )}
            {type === "time_based" && (
              <TimeBasedConfigFields config={config} onConfigChange={onConfigChange} />
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const WEEKDAY_CHIPS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 0, label: "Sun" },
]
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/** Plain-words reading of a cron line, or null when it is not a valid one. */
function describeCron(expr: string): string | null {
  const c = parseCron(expr)
  if (!c) return null
  const f = expr.trim().split(/\s+/)
  const [min, hour, dom, mon, dow] = f
  const two = (n: string) => n.padStart(2, "0")
  let when: string
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) when = `at ${two(hour)}:${two(min)}`
  else if (min.startsWith("*/") && hour === "*") when = `every ${min.slice(2)} minutes`
  else if (min === "*" && hour === "*") when = "every minute"
  else when = `at minutes ${min} past hours ${hour}`
  const days =
    dow !== "*" ? ` on weekday ${[...c.dow].sort().map((d) => WEEKDAY_NAMES[d]).join(", ")}` : ""
  const dates = dom !== "*" ? ` on day ${dom} of the month` : ""
  const months = mon !== "*" ? ` in month ${mon}` : ""
  return `Runs ${when}${days}${dates}${months}.`
}

/** Settings of a time-based trigger. Reads the old plain-text schedule too;
 *  the first change saves the new shape. */
function TimeBasedConfigFields({
  config,
  onConfigChange,
}: {
  config: Record<string, unknown>
  onConfigChange: (c: Record<string, unknown>) => void
}) {
  // Read the schedule as it is saved, even half-typed (a cron line being
  // written, no weekday chosen yet) — never snap back to "every day".
  const rawSchedule = config.schedule
  const legacy = typeof rawSchedule === "string" ? normalizeTimeBasedConfig({ schedule: rawSchedule }) : null
  const rs = rawSchedule && typeof rawSchedule === "object" ? (rawSchedule as { kind?: unknown; time?: unknown; days?: unknown; expr?: unknown }) : null
  const rsTime = typeof rs?.time === "string" ? rs.time : "09:00"
  const schedule: TimeBasedSchedule =
    legacy?.schedule ??
    (typeof rawSchedule === "string" && rawSchedule.trim() !== ""
      ? { kind: "cron", expr: rawSchedule.trim() }
      : rs?.kind === "cron"
        ? { kind: "cron", expr: typeof rs.expr === "string" ? rs.expr : "" }
        : rs?.kind === "weekly"
          ? { kind: "weekly", days: Array.isArray(rs.days) ? rs.days.filter((d): d is number => typeof d === "number") : [], time: rsTime }
          : { kind: "daily", time: rsTime })
  const audienceRaw = config.audience as { kind?: unknown; tag_id?: unknown } | undefined
  const audience: TimeBasedAudience =
    audienceRaw?.kind === "tag"
      ? { kind: "tag", tag_id: typeof audienceRaw.tag_id === "string" ? audienceRaw.tag_id : "" }
      : { kind: "none" }

  const save = (next: { schedule?: TimeBasedSchedule; audience?: TimeBasedAudience }) =>
    onConfigChange({ ...config, schedule: next.schedule ?? schedule, audience: next.audience ?? audience })

  const time = schedule.kind === "cron" ? "09:00" : schedule.time
  const cronPreview = schedule.kind === "cron" ? describeCron(schedule.expr) : null

  return (
    <div className="space-y-3">
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="tb-kind">
          Repeat
        </label>
        <select
          id="tb-kind"
          className={SELECT_CLASS}
          value={schedule.kind}
          onChange={(e) => {
            const kind = e.target.value
            if (kind === "daily") save({ schedule: { kind: "daily", time } })
            else if (kind === "weekly") save({ schedule: { kind: "weekly", days: [1], time } })
            else save({ schedule: { kind: "cron", expr: "0 9 * * *" } })
          }}
        >
          <option value="daily">Every day</option>
          <option value="weekly">On these days</option>
          <option value="cron">Advanced (cron)</option>
        </select>
      </div>
      {schedule.kind !== "cron" && (
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="tb-time">
            Time
          </label>
          <Input
            id="tb-time"
            type="time"
            value={time}
            onChange={(e) => {
              if (!e.target.value) return
              save({ schedule: { ...schedule, time: e.target.value } })
            }}
            className="w-32 bg-slate-100 text-slate-800"
          />
        </div>
      )}
      {schedule.kind === "weekly" && (
        <div>
          <span className="mb-1 block text-xs font-medium text-slate-500">Days</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days of the week">
            {WEEKDAY_CHIPS.map((d) => {
              const on = schedule.days.includes(d.value)
              return (
                <button
                  key={d.value}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    save({
                      schedule: {
                        ...schedule,
                        days: on ? schedule.days.filter((x) => x !== d.value) : [...schedule.days, d.value].sort(),
                      },
                    })
                  }
                  className={cn(
                    "min-h-9 min-w-11 rounded-md border px-2 text-xs font-medium",
                    on ? "border-primary bg-primary text-white" : "border-slate-200 bg-slate-100 text-slate-700",
                  )}
                >
                  {d.label}
                </button>
              )
            })}
          </div>
          {schedule.days.length === 0 && <p className="mt-1 text-xs text-rose-600">Pick at least one day.</p>}
        </div>
      )}
      {schedule.kind === "cron" && (
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="tb-cron">
            Cron line (minute hour day month weekday)
          </label>
          <Input
            id="tb-cron"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="0 9 * * 1"
            value={schedule.expr}
            onChange={(e) => save({ schedule: { kind: "cron", expr: e.target.value } })}
            className="bg-slate-100 font-mono text-slate-800"
          />
          <p className={cn("mt-1 text-xs", cronPreview ? "text-slate-500" : "text-rose-600")} aria-live="polite">
            {cronPreview ?? "Not a valid cron line. Example: 0 9 * * 1 is Mondays at 09:00."}
          </p>
        </div>
      )}
      <p className="text-xs text-slate-500">Times are in your business time zone.</p>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor="tb-audience">
          Run for
        </label>
        <select
          id="tb-audience"
          className={SELECT_CLASS}
          value={audience.kind}
          onChange={(e) =>
            save({ audience: e.target.value === "tag" ? { kind: "tag", tag_id: "" } : { kind: "none" } })
          }
        >
          <option value="none">Run once</option>
          <option value="tag">Everyone with a tag</option>
        </select>
      </div>
      {audience.kind === "tag" && (
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500">Tag</label>
          <TagSelect value={audience.tag_id} onChange={(v) => save({ audience: { kind: "tag", tag_id: v } })} />
          <p className="mt-1 text-xs text-slate-500">Up to 2000 contacts each time. People who opted out are skipped.</p>
        </div>
      )}
    </div>
  )
}

function KeywordMatchConfig({
  config,
  onChange,
}: {
  config: KeywordMatchTriggerConfig
  onChange: (c: Record<string, unknown>) => void
}) {
  const keywords = config?.keywords ?? []
  // Keep a local draft string so the comma and trailing space aren't
  // stripped on every keystroke (which made multi-word, comma-separated
  // entry like "SEO, search engine optimization" impossible to type).
  // We only parse into the keywords array on blur, then re-display the
  // cleaned, rejoined form. Seeded once on mount; this component remounts
  // when the trigger type changes, so the seed stays in sync.
  const [draft, setDraft] = useState(keywords.join(", "))

  function commit() {
    const parsed = draft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    setDraft(parsed.join(", "))
    onChange({ ...config, keywords: parsed })
  }

  return (
    <div className="space-y-2">
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-500">
          Keywords (comma-separated)
        </label>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              commit()
            }
          }}
          placeholder="e.g. pricing, demo request, talk to sales"
          className="bg-slate-100 text-slate-800"
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-slate-500">
          Match type
        </label>
        <select
          value={config?.match_type ?? "contains"}
          onChange={(e) => onChange({ ...config, match_type: e.target.value as "exact" | "contains" })}
          className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800 focus:outline-none"
        >
          <option value="contains">Contains</option>
          <option value="exact">Exact</option>
        </select>
      </div>
    </div>
  )
}

// ------------------------------------------------------------
// Step list + card + connectors
// ------------------------------------------------------------

type ParentScope =
  | { kind: "root" }
  | { kind: "branch"; parentCid: string; branch: string }

type StepPath = (
  | { kind: "root"; index: number }
  | { kind: "branch"; parentCid: string; branch: string; index: number }
)[]

interface StepListProps {
  steps: BuilderStep[]
  parentPath: StepPath
  expandedId: string | null
  setExpandedId: (id: string | null) => void
  updateStep: (path: StepPath, updater: (s: BuilderStep) => BuilderStep) => void
  addStepAt: (parent: ParentScope, index: number, type: AutomationStepType) => void
  deleteStepAt: (path: StepPath) => void
  moveStepAt: (path: StepPath, direction: -1 | 1) => void
}

function StepList(props: StepListProps) {
  const { steps, parentPath, ...rest } = props
  const parentScope: ParentScope =
    parentPath.length === 0
      ? { kind: "root" }
      : (() => {
          const last = parentPath[parentPath.length - 1]
          if (last.kind !== "branch") return { kind: "root" } as const
          return { kind: "branch", parentCid: last.parentCid, branch: last.branch } as const
        })()

  return (
    <div className="flex flex-col items-center">
      <AddButton onPick={(t) => props.addStepAt(parentScope, 0, t)} />
      {steps.map((step, idx) => (
        <StepRenderer
          key={step.cid}
          step={step}
          index={idx}
          total={steps.length}
          parentScope={parentScope}
          parentPath={parentPath}
          {...rest}
        />
      ))}
    </div>
  )
}

function StepRenderer({
  step,
  index,
  total,
  parentScope,
  parentPath,
  ...props
}: {
  step: BuilderStep
  index: number
  total: number
  parentScope: ParentScope
  parentPath: StepPath
} & Omit<StepListProps, "steps" | "parentPath">) {
  const path: StepPath = [
    ...parentPath,
    parentScope.kind === "root"
      ? { kind: "root", index }
      : { kind: "branch", parentCid: parentScope.parentCid, branch: parentScope.branch, index },
  ]
  const meta = STEP_META[step.step_type]
  const Icon = meta.icon
  const expanded = props.expandedId === step.cid
  const isCondition = step.step_type === "condition"
  const isSplit = step.step_type === "ab_split"
  const isOutcome = step.step_type === "wait_outcome"
  // Card widths on mobile fill the full canvas column (max-w-2xl px-4
  // still keeps them reasonable). On sm+ the original fixed widths
  // come back so the flow visual stays recognisable.
  const width = isCondition || isSplit || isOutcome
    ? "w-full max-w-[400px] sm:w-[400px]"
    : "w-full max-w-[320px] sm:w-80"

  return (
    <>
      <div className={cn("z-10 flex flex-col", width)}>
        <div
          className={cn(
            "rounded-lg border border-slate-200 border-l-4 bg-white shadow-lg",
            meta.border,
          )}
        >
          <button
            type="button"
            onClick={() => props.setExpandedId(expanded ? null : step.cid)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left"
          >
            <GripVertical className="h-4 w-4 flex-shrink-0 text-slate-600" aria-hidden />
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-slate-100 text-slate-800/80">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">
                {isCondition ? "Condition" : isSplit ? "Split" : isOutcome || step.step_type === "wait" ? "Wait" : "Action"}
              </div>
              <div className="truncate text-sm font-medium text-slate-800">{meta.label}</div>
              <div className="truncate text-[11px] text-slate-500">{previewFor(step)}</div>
            </div>
            <ChevronDown
              className={cn("h-4 w-4 text-slate-500 transition-transform", expanded && "rotate-180")}
            />
          </button>
          {expanded && (
            <div className="border-t border-slate-200 px-4 py-3">
              <StepEditor
                step={step}
                onChange={(next) => props.updateStep(path, () => next)}
              />
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-200 pt-3">
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === 0}
                    aria-label="Move up"
                    onClick={() => props.moveStepAt(path, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === total - 1}
                    aria-label="Move down"
                    onClick={() => props.moveStepAt(path, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => props.deleteStepAt(path)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </Button>
              </div>
            </div>
          )}
        </div>

        {isCondition && (
          <ConditionBranches step={step} parentPath={path} {...props} />
        )}
        {isOutcome && (
          <ConditionBranches
            step={step}
            parentPath={path}
            yesLabel="Happened"
            noLabel="Time ran out"
            {...props}
          />
        )}
        {isSplit && <SplitBranches step={step} parentPath={path} {...props} />}
      </div>

      <AddButton
        onPick={(t) => props.addStepAt(parentScope, index + 1, t)}
      />
    </>
  )
}

function ConditionBranches({
  step,
  parentPath,
  yesLabel = "Yes",
  noLabel = "No",
  ...props
}: {
  step: BuilderStep
  parentPath: StepPath
  yesLabel?: string
  noLabel?: string
} & Omit<StepListProps, "steps" | "parentPath">) {
  const yes = step.branches?.yes ?? []
  const no = step.branches?.no ?? []
  // Build the child scope by appending a branch marker. The scope the
  // StepList uses is driven by the LAST element of parentPath, so the
  // tail's `index` doesn't matter — it's replaced per child during walks.
  const yesPath: StepPath = [
    ...parentPath,
    { kind: "branch", parentCid: step.cid, branch: "yes", index: 0 },
  ]
  const noPath: StepPath = [
    ...parentPath,
    { kind: "branch", parentCid: step.cid, branch: "no", index: 0 },
  ]
  return (
    // Stack Yes/No vertically on mobile — two columns at 375px would
    // cram each branch to ~170px which is too narrow for the nested
    // cards. Two-column grid returns on sm+.
    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
      <BranchColumn label={yesLabel} color="text-primary">
        <StepList {...props} steps={yes} parentPath={yesPath} />
      </BranchColumn>
      <BranchColumn label={noLabel} color="text-rose-400">
        <StepList {...props} steps={no} parentPath={noPath} />
      </BranchColumn>
    </div>
  )
}

function SplitBranches({
  step,
  parentPath,
  ...props
}: {
  step: BuilderStep
  parentPath: StepPath
} & Omit<StepListProps, "steps" | "parentPath">) {
  const variants = readVariantsLenient(step.step_config)
  // One column per variant; the column's key (v0..v3) is the variant's position.
  return (
    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
      {variants.slice(0, AB_MAX_VARIANTS).map((v, i) => {
        const key = AB_BRANCH_KEYS[i]
        const childPath: StepPath = [
          ...parentPath,
          { kind: "branch", parentCid: step.cid, branch: key, index: 0 },
        ]
        return (
          <BranchColumn key={key} label={`${v.label.trim() || `Variant ${i + 1}`} · ${v.weight}%`} color="text-amber-500">
            <StepList {...props} steps={step.branches?.[key] ?? []} parentPath={childPath} />
          </BranchColumn>
        )
      })}
    </div>
  )
}

function WaitOutcomeEditor({
  step,
  onChange,
}: {
  step: BuilderStep
  onChange: (next: BuilderStep) => void
}) {
  const chosen = readWaitOutcomes(step.step_config)
  const cfg = step.step_config
  const unit = cfg.unit === "hours" ? "hours" : "days"
  const problem = waitOutcomeProblem(cfg)

  function set(patch: Record<string, unknown>) {
    onChange({ ...step, step_config: { ...cfg, ...patch } })
  }
  function toggle(o: WaitOutcome) {
    const next = chosen.includes(o) ? chosen.filter((x) => x !== o) : [...chosen, o]
    set({ outcomes: WAIT_OUTCOMES.filter((x) => next.includes(x)) })
  }

  return (
    <>
      <fieldset className="mb-3">
        <legend className="mb-1 block text-xs font-medium text-slate-500">Wait until any of these happens</legend>
        {WAIT_OUTCOMES.map((o) => (
          <label key={o} className="mb-1.5 flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={chosen.includes(o)}
              onChange={() => toggle(o)}
              className="mt-0.5 accent-violet-600"
            />
            <span className="min-w-0 text-sm text-slate-800">
              {WAIT_OUTCOME_LABELS[o]}
              <span className="block text-[11px] leading-relaxed text-slate-500">{WAIT_OUTCOME_HINTS[o]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="grid grid-cols-2 gap-2">
        <FieldBlock label="Wait up to">
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            value={typeof cfg.amount === "number" && Number.isFinite(cfg.amount) ? cfg.amount : ""}
            onChange={(e) => set({ amount: e.target.value === "" ? 0 : Math.max(0, Number(e.target.value) || 0) })}
            className="bg-slate-100 text-slate-800"
          />
        </FieldBlock>
        <FieldBlock label="Unit">
          <select
            value={unit}
            onChange={(e) => set({ unit: e.target.value })}
            className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800"
          >
            <option value="hours">Hours</option>
            <option value="days">Days</option>
          </select>
        </FieldBlock>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
        Counts only what happens after this step starts. Steps under <strong>Happened</strong> run as soon
        as it does; steps under <strong>Time ran out</strong> run when the wait ends (1 hour to 30 days).
      </p>
      {problem && <p className="mt-1 text-[11px] text-rose-500" role="alert">{problem}</p>}
    </>
  )
}

function AbSplitEditor({
  step,
  onChange,
}: {
  step: BuilderStep
  onChange: (next: BuilderStep) => void
}) {
  const variants = readVariantsLenient(step.step_config)
  const total = variants.reduce((n, v) => n + (Number.isFinite(v.weight) ? v.weight : 0), 0)
  const problem = abSplitProblem(step.step_config)

  function setVariants(next: { label: string; weight: number }[], branches?: Record<string, BuilderStep[]>) {
    onChange({ ...step, step_config: { ...step.step_config, variants: next }, branches: branches ?? step.branches })
  }
  function patch(i: number, p: Partial<{ label: string; weight: number }>) {
    setVariants(variants.map((v, j) => (j === i ? { ...v, ...p } : v)))
  }
  function add() {
    if (variants.length >= AB_MAX_VARIANTS) return
    const label = String.fromCharCode(65 + variants.length)
    setVariants([...variants, { label, weight: 1 }], { ...step.branches, [AB_BRANCH_KEYS[variants.length]]: [] })
  }
  function remove(i: number) {
    if (variants.length <= AB_MIN_VARIANTS) return
    // A variant with steps under it: those steps go too, so ask first.
    const own = step.branches?.[AB_BRANCH_KEYS[i]] ?? []
    if (own.length > 0 && !window.confirm(`Remove "${variants[i]?.label || `variant ${i + 1}`}" and the ${own.length} step${own.length === 1 ? "" : "s"} under it?`)) return
    // Steps under the later variants move up one place with them.
    const kids = AB_BRANCH_KEYS.map((k) => step.branches?.[k] ?? [])
    kids.splice(i, 1)
    const next: Record<string, BuilderStep[]> = {}
    kids.forEach((list, j) => { next[AB_BRANCH_KEYS[j]] = list })
    setVariants(variants.filter((_, j) => j !== i), next)
  }
  function evenSplit() {
    const n = variants.length
    const base = Math.floor(100 / n)
    setVariants(variants.map((v, j) => ({ ...v, weight: base + (j === 0 ? 100 - base * n : 0) })))
  }

  return (
    <>
      {variants.map((v, i) => (
        <div key={i} className="mb-2 flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor={`${step.cid}-label-${i}`}>
              Name
            </label>
            <Input
              id={`${step.cid}-label-${i}`}
              maxLength={AB_LABEL_MAX}
              value={v.label}
              onChange={(e) => patch(i, { label: e.target.value })}
              className="bg-slate-100 text-slate-800"
            />
          </div>
          <div className="w-20 flex-shrink-0">
            <label className="mb-1 block text-xs font-medium text-slate-500" htmlFor={`${step.cid}-weight-${i}`}>
              Share %
            </label>
            <Input
              id={`${step.cid}-weight-${i}`}
              type="number"
              inputMode="numeric"
              min={1}
              max={100}
              value={Number.isFinite(v.weight) ? v.weight : ""}
              onChange={(e) => patch(i, { weight: e.target.value === "" ? 0 : Math.round(Number(e.target.value)) || 0 })}
              className="bg-slate-100 text-slate-800"
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Remove variant ${v.label || i + 1}`}
            disabled={variants.length <= AB_MIN_VARIANTS}
            onClick={() => remove(i)}
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={variants.length >= AB_MAX_VARIANTS} onClick={add}>
          <Plus className="h-3.5 w-3.5" />
          Add variant
        </Button>
        <Button variant="ghost" size="sm" onClick={evenSplit}>
          Split evenly
        </Button>
      </div>
      <p className={cn("mt-2 text-xs", problem ? "text-rose-500" : "text-slate-500")} role={problem ? "alert" : undefined}>
        {problem ?? `Total ${total}%. The same contact always gets the same variant; before someone is a contact, each run is picked at random.`}
      </p>
    </>
  )
}

function BranchColumn({
  label,
  color,
  children,
}: {
  label: string
  color: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center">
      <div className={cn("mb-2 text-[11px] font-semibold uppercase", color)}>{label}</div>
      {children}
    </div>
  )
}

function AddButton({ onPick }: { onPick: (t: AutomationStepType) => void }) {
  const { triggerType } = useContext(BuilderInfoContext)
  const steps = ADDABLE_STEPS.filter((t) => t !== "follow_gate" || triggerType === "comment_keyword_match")
  return (
    <div className="relative flex flex-col items-center">
      <div className="h-4 w-[2px] bg-slate-100" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger
          className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-dashed border-slate-200 bg-white text-slate-500 transition-colors hover:border-primary hover:bg-primary/10 hover:text-primary data-[popup-open]:border-primary data-[popup-open]:bg-primary/20 data-[popup-open]:text-primary"
          aria-label="Add step"
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-80 min-w-56 overflow-y-auto border-slate-200 bg-white"
        >
          {steps.map((t) => {
            const Icon = STEP_META[t].icon
            return (
              <DropdownMenuItem key={t} onClick={() => onPick(t)}>
                <Icon className="h-4 w-4" />
                {STEP_META[t].label}
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="h-4 w-[2px] bg-slate-100" aria-hidden />
    </div>
  )
}

// ------------------------------------------------------------
// Per-step config editor
// ------------------------------------------------------------

function StepEditor({
  step,
  onChange,
}: {
  step: BuilderStep
  onChange: (s: BuilderStep) => void
}) {
  const cfg = step.step_config
  const set = (patch: Record<string, unknown>) =>
    onChange({ ...step, step_config: { ...cfg, ...patch } })

  switch (step.step_type) {
    case "send_message":
      return (
        <FieldBlock label="Message text">
          <Textarea
            value={(cfg.text as string) ?? ""}
            onChange={(e) => set({ text: e.target.value })}
            placeholder="Hi! Thanks for reaching out…"
            className="min-h-24 bg-slate-100 text-slate-800"
          />
        </FieldBlock>
      )
    case "send_template":
      return (
        <SendTemplateFields
          templateName={(cfg.template_name as string) ?? ""}
          language={(cfg.language as string) ?? ""}
          onChange={(patch) => set(patch)}
        />
      )
    case "add_tag":
    case "remove_tag":
      return (
        <FieldBlock label="Tag">
          <TagSelect
            value={(cfg.tag_id as string) ?? ""}
            onChange={(v) => set({ tag_id: v })}
          />
        </FieldBlock>
      )
    case "assign_conversation":
      return (
        <>
          <FieldBlock label="Mode">
            <select
              value={(cfg.mode as string) ?? "round_robin"}
              onChange={(e) => set({ mode: e.target.value })}
              className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800"
            >
              <option value="round_robin">Round robin — the team takes turns</option>
              <option value="least_busy">Least busy — fewest open chats</option>
              <option value="specific">Specific person</option>
            </select>
          </FieldBlock>
          {cfg.mode === "specific" ? (
            <FieldBlock label="Agent">
              <AgentSelect
                value={(cfg.agent_id as string) ?? ""}
                onChange={(v) => set({ agent_id: v })}
              />
            </FieldBlock>
          ) : (
            <FieldBlock label="Team">
              <TeamPicker value={(cfg.team_user_ids as string[]) ?? []} onChange={(v) => set({ team_user_ids: v })} />
            </FieldBlock>
          )}
        </>
      )
    case "update_contact_field":
      return (
        <>
          <FieldBlock label="Field">
            <select
              value={(cfg.field as string) ?? "name"}
              onChange={(e) => set({ field: e.target.value })}
              className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800"
            >
              <option value="name">Name</option>
              <option value="email">Email</option>
              <option value="company">Company</option>
            </select>
          </FieldBlock>
          <FieldBlock label="Value">
            <Input
              value={(cfg.value as string) ?? ""}
              onChange={(e) => set({ value: e.target.value })}
              className="bg-slate-100 text-slate-800"
            />
          </FieldBlock>
        </>
      )
    case "wait":
      return (
        <div className="grid grid-cols-2 gap-2">
          <FieldBlock label="Amount">
            <Input
              type="number"
              min={1}
              value={(cfg.amount as number) ?? 1}
              onChange={(e) => set({ amount: Math.max(1, Number(e.target.value)) })}
              className="bg-slate-100 text-slate-800"
            />
          </FieldBlock>
          <FieldBlock label="Unit">
            <select
              value={(cfg.unit as string) ?? "hours"}
              onChange={(e) => set({ unit: e.target.value })}
              className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800"
            >
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </select>
          </FieldBlock>
        </div>
      )
    case "condition":
      return (
        <>
          <FieldBlock label="Subject">
            <select
              value={(cfg.subject as string) ?? "tag_presence"}
              onChange={(e) => set({ subject: e.target.value })}
              className="w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-sm text-slate-800"
            >
              <option value="tag_presence">Tag presence</option>
              <option value="contact_field">Contact field</option>
              <option value="message_content">Message content</option>
              <option value="time_of_day">Time of day</option>
            </select>
          </FieldBlock>
          <FieldBlock label="Operand">
            <Input
              placeholder={
                cfg.subject === "time_of_day"
                  ? "HH:mm-HH:mm"
                  : cfg.subject === "contact_field"
                  ? "name / email / company"
                  : cfg.subject === "tag_presence"
                  ? "tag id"
                  : ""
              }
              value={(cfg.operand as string) ?? ""}
              onChange={(e) => set({ operand: e.target.value })}
              className="bg-slate-100 text-slate-800"
            />
          </FieldBlock>
          {(cfg.subject === "contact_field" || cfg.subject === "message_content") && (
            <FieldBlock label="Value">
              <Input
                value={(cfg.value as string) ?? ""}
                onChange={(e) => set({ value: e.target.value })}
                className="bg-slate-100 text-slate-800"
              />
            </FieldBlock>
          )}
        </>
      )
    case "ab_split":
      return <AbSplitEditor step={step} onChange={onChange} />
    case "wait_outcome":
      return <WaitOutcomeEditor step={step} onChange={onChange} />
    case "send_webhook":
      return (
        <>
          <FieldBlock label="URL">
            <Input
              value={(cfg.url as string) ?? ""}
              onChange={(e) => set({ url: e.target.value })}
              className="bg-slate-100 text-slate-800"
            />
          </FieldBlock>
          <FieldBlock label="Body template (JSON)">
            <Textarea
              value={(cfg.body_template as string) ?? ""}
              onChange={(e) => set({ body_template: e.target.value })}
              className="min-h-20 bg-slate-100 font-mono text-xs text-slate-800"
            />
          </FieldBlock>
        </>
      )
    case "close_conversation":
      return (
        <p className="text-xs text-slate-500">
          Sets the conversation status to &quot;closed&quot;. No configuration needed.
        </p>
      )
    case "send_catalog_item":
      return (
        <FieldBlock label="Product">
          <CatalogProductSelect
            value={{ catalog_id: (cfg.catalog_id as string) ?? "", retailer_id: (cfg.retailer_id as string) ?? "" }}
            onChange={(v) => set(v)}
          />
        </FieldBlock>
      )
    case "create_lead":
      return <CreateLeadFields cfg={cfg} set={set} />
    case "follow_gate":
      return <FollowGateFields cfg={cfg} set={set} />
    default:
      return null
  }
}

/**
 * Follow gate — comment a word → button card → follow check → link.
 * Meta only reveals "follows us?" after the person taps, so the card
 * comes first. Instagram only; Facebook Pages have no follow field, so
 * there the link is sent right after the tap.
 */
function FollowGateFields({
  cfg,
  set,
}: {
  cfg: Record<string, unknown>
  set: (patch: Record<string, unknown>) => void
}) {
  const { triggerType, automationId } = useContext(BuilderInfoContext)
  const [stats, setStats] = useState<{ shown: number; tapped: number; followed: number; delivered: number; opened: number } | null>(null)
  const content = (cfg.content && typeof cfg.content === "object" ? cfg.content : { kind: "link", url: "" }) as {
    kind?: string
    url?: string
    text?: string
  }
  const kind = content.kind === "text" ? "text" : content.kind === "file" ? "file" : "link"
  const str = (k: string) => (typeof cfg[k] === "string" ? (cfg[k] as string) : "")

  useEffect(() => {
    if (!automationId) return
    let alive = true
    apiFetch(`/api/automations/${automationId}/gate-stats`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { stats?: typeof stats }) => { if (alive) setStats(j.stats ?? null) })
      .catch((err) => console.error("[automation builder] gate stats failed:", err))
    return () => { alive = false }
  }, [automationId])

  return (
    <>
      {triggerType !== "comment_keyword_match" && (
        <p className="rounded-md bg-amber-50 p-2 text-xs text-amber-800">
          This step only works when the trigger is a comment keyword. Change the trigger above or remove this step.
        </p>
      )}
      <p className="rounded-md bg-slate-100 p-2 text-xs text-slate-600">
        The commenter gets one private message with a button. When they tap it, we check whether they follow you
        (Instagram only), then send them a private link that works once, for one person, until it expires.
        Instagram shows this to us only after the tap, never from the comment alone.
      </p>
      <p className="rounded-md bg-amber-50 p-2 text-xs text-amber-800">
        Needs Meta App Review (Advanced Access for comments and messages) and a verified business. Until Meta approves
        it, comments from people who are not testers will not reach this automation. Meta allows 750 private replies
        per hour per account.
      </p>
      <FieldBlock label="Card message (the first thing they see)">
        <Textarea
          value={str("card_text")}
          onChange={(e) => set({ card_text: e.target.value })}
          maxLength={640}
          placeholder="Thanks for commenting! Tap below and we will send you the guide."
          className="min-h-20 bg-slate-100 text-slate-800"
        />
      </FieldBlock>
      <FieldBlock label="Button label">
        <Input value={str("button_label")} maxLength={20} onChange={(e) => set({ button_label: e.target.value })} className="bg-slate-100 text-slate-800" />
      </FieldBlock>
      <label className="flex items-center gap-2 text-xs text-slate-700">
        <Switch checked={cfg.require_follow !== false} onCheckedChange={(v) => set({ require_follow: v })} />
        Only send the link to people who follow us (Instagram)
      </label>
      {cfg.require_follow !== false && (
        <>
          <FieldBlock label="If they do not follow yet">
            <Textarea value={str("not_following_text")} maxLength={640} onChange={(e) => set({ not_following_text: e.target.value })} className="min-h-16 bg-slate-100 text-slate-800" />
          </FieldBlock>
          <FieldBlock label="Re-check button label">
            <Input value={str("recheck_label")} maxLength={20} onChange={(e) => set({ recheck_label: e.target.value })} className="bg-slate-100 text-slate-800" />
          </FieldBlock>
        </>
      )}
      <FieldBlock label="What they receive">
        <select
          value={kind}
          onChange={(e) => set({ content: e.target.value === "text" ? { kind: "text", text: "" } : { kind: "link", url: "" } })}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800 outline-none focus:border-violet-400"
        >
          <option value="link">A link (sent as a private one-time link)</option>
          <option value="text">A text message</option>
          {kind === "file" && <option value="file">An uploaded file (already set)</option>}
        </select>
      </FieldBlock>
      {kind === "link" && (
        <FieldBlock label="Link address (https://…)">
          <Input value={content.url ?? ""} onChange={(e) => set({ content: { kind: "link", url: e.target.value } })} inputMode="url" autoCapitalize="none" placeholder="https://example.com/guide.pdf" className="bg-slate-100 text-slate-800" />
        </FieldBlock>
      )}
      {kind === "text" && (
        <FieldBlock label="Text to send">
          <Textarea value={content.text ?? ""} onChange={(e) => set({ content: { kind: "text", text: e.target.value } })} className="min-h-16 bg-slate-100 text-slate-800" />
        </FieldBlock>
      )}
      <FieldBlock label="Link stays valid for (hours)">
        <Input
          type="number"
          min={1}
          max={720}
          value={typeof cfg.expire_hours === "number" ? cfg.expire_hours : 24}
          onChange={(e) => set({ expire_hours: Math.min(720, Math.max(1, Number(e.target.value) || 24)) })}
          className="bg-slate-100 text-slate-800"
        />
      </FieldBlock>
      <FieldBlock label="Preview of the card">
        <div className="max-w-xs rounded-2xl border border-slate-200 bg-white p-3 text-sm text-slate-800 shadow-sm">
          <p className="whitespace-pre-wrap">{str("card_text") || "Your card message appears here."}</p>
          <div className="mt-2 rounded-lg border border-slate-200 py-1.5 text-center text-xs font-medium text-blue-600">
            {str("button_label") || "Send me the link"}
          </div>
        </div>
      </FieldBlock>
      {stats ? (
        <p className="text-xs text-slate-600">
          So far: {stats.shown} cards sent, {stats.tapped} tapped, {stats.followed} follow, {stats.delivered} got the link, {stats.opened} opened it.
        </p>
      ) : automationId ? null : (
        <p className="text-xs text-slate-400">Numbers appear here once the automation is saved and running.</p>
      )}
    </>
  )
}

/**
 * Create Lead — the step's own fields.
 *
 * ── Why the mode picker comes first ─────────────────────────────────
 *
 * Everything below it changes meaning depending on the answer: with a
 * word mode the box underneath is a keyword list, with AI it is a
 * sentence describing what counts. Putting the choice first means the
 * fields never appear to change under somebody's hands.
 *
 * The AI option is marked with what it costs, because the alternative
 * is free and a person choosing between them deserves to know that
 * before they pick rather than when the bill arrives.
 */
function CreateLeadFields({
  cfg,
  set,
}: {
  cfg: Record<string, unknown>
  set: (patch: Record<string, unknown>) => void
}) {
  const mode = (cfg.match_mode as string) ?? "word"
  const keywords = Array.isArray(cfg.keywords) ? (cfg.keywords as string[]) : []
  const isAi = mode === "ai"

  return (
    <>
      <FieldBlock label="Create a lead when…">
        <select
          value={mode}
          onChange={(e) => set({ match_mode: e.target.value })}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800 outline-none focus:border-violet-400"
        >
          {(Object.keys(MATCH_MODE_LABELS) as MatchMode[]).map((m) => (
            <option key={m} value={m}>
              {MATCH_MODE_LABELS[m].label}
            </option>
          ))}
          <option value="ai">AI decides — reads what they meant</option>
        </select>
        <p className="mt-1 text-[11px] text-slate-400">
          {isAi
            ? "Costs about a paisa per message. Use it when the words are unlistable."
            : MATCH_MODE_LABELS[mode as MatchMode]?.hint}
        </p>
      </FieldBlock>

      {isAi ? (
        <FieldBlock label="What counts as an enquiry (optional)">
          <Textarea
            value={(cfg.ai_instruction as string) ?? ""}
            onChange={(e) => set({ ai_instruction: e.target.value })}
            placeholder="Leave empty to use what you wrote in Settings → Leads. Or describe it here, e.g. anyone asking about prices, dates or how to join."
            className="min-h-16 bg-slate-100 text-xs text-slate-800"
          />
        </FieldBlock>
      ) : (
        <>
          <FieldBlock label="Words (comma separated — leave empty for every message)">
            <Input
              value={keywords.join(", ")}
              onChange={(e) =>
                set({
                  keywords: e.target.value
                    .split(",")
                    .map((k) => k.trim())
                    .filter(Boolean),
                })
              }
              placeholder="fees, price, admission, book"
              className="h-9 bg-slate-100 text-xs text-slate-800"
            />
          </FieldBlock>

          {mode === "similar" && (
            <FieldBlock label={`How close (${Math.round(((cfg.similarity as number) ?? 0.8) * 100)}%)`}>
              <input
                type="range"
                min={50}
                max={99}
                value={Math.round(((cfg.similarity as number) ?? 0.8) * 100)}
                onChange={(e) => set({ similarity: Number(e.target.value) / 100 })}
                className="w-full accent-violet-600"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                Lower catches more typos and more wrong matches. 80% is where
                &ldquo;admision&rdquo; matches &ldquo;admission&rdquo; and &ldquo;submission&rdquo;
                still does not.
              </p>
            </FieldBlock>
          )}
        </>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <FieldBlock label="Source">
          <Input
            value={(cfg.source as string) ?? ""}
            onChange={(e) => set({ source: e.target.value })}
            placeholder="whatsapp"
            className="h-9 bg-slate-100 text-xs text-slate-800"
          />
        </FieldBlock>
        <FieldBlock label="Score">
          <Input
            value={(cfg.score as string) ?? ""}
            onChange={(e) => set({ score: e.target.value })}
            placeholder="warm"
            className="h-9 bg-slate-100 text-xs text-slate-800"
          />
        </FieldBlock>
      </div>

      <FieldBlock label="Who gets it">
        <select
          value={(cfg.assign_method as string) ?? (cfg.assign_to && cfg.assign_to !== "pool" ? "specific" : "pool")}
          onChange={(e) => set({ assign_method: e.target.value })}
          className="h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800 outline-none focus:border-violet-400"
        >
          <option value="pool">Leave in New Leads for anyone to claim</option>
          <option value="round_robin">Round robin — the team takes turns</option>
          <option value="least_busy">Least busy — fewest open chats</option>
          <option value="specific">A specific person</option>
        </select>
        <p className="mt-1 text-[11px] text-slate-400">
          Every automatic assignment is shown on the lead with the reason, and the person gets a notification.
        </p>
      </FieldBlock>
      {((cfg.assign_method as string) ?? (cfg.assign_to && cfg.assign_to !== "pool" ? "specific" : "pool")) === "specific" && (
        <FieldBlock label="Person">
          <AgentSelect value={cfg.assign_to && cfg.assign_to !== "pool" ? (cfg.assign_to as string) : ""} onChange={(v) => set({ assign_to: v })} />
        </FieldBlock>
      )}
      {["round_robin", "least_busy"].includes((cfg.assign_method as string) ?? "") && (
        <FieldBlock label="Team">
          <TeamPicker value={(cfg.team_user_ids as string[]) ?? []} onChange={(v) => set({ team_user_ids: v })} />
        </FieldBlock>
      )}
      {((cfg.assign_method as string) ?? (cfg.assign_to && cfg.assign_to !== "pool" ? "specific" : "pool")) !== "pool" && (
        <>
          <label className="mt-1 flex items-start gap-2">
            <input
              type="checkbox"
              checked={cfg.sticky !== false}
              onChange={(e) => set({ sticky: e.target.checked })}
              className="mt-0.5 accent-violet-600"
            />
            <span className="text-[11px] text-slate-600">Keep with the person already handling this customer&rsquo;s chat (if they are available)</span>
          </label>
          <label className="mt-1 flex items-start gap-2">
            <input
              type="checkbox"
              checked={cfg.also_assign_chat !== false}
              onChange={(e) => set({ also_assign_chat: e.target.checked })}
              className="mt-0.5 accent-violet-600"
            />
            <span className="text-[11px] text-slate-600">Give the customer&rsquo;s chat to the same person</span>
          </label>
        </>
      )}

      <label className="mt-1 flex items-start gap-2">
        <input
          type="checkbox"
          checked={cfg.skip_if_open_lead !== false}
          onChange={(e) => set({ skip_if_open_lead: e.target.checked })}
          className="mt-0.5 accent-violet-600"
        />
        <span className="text-[11px] leading-relaxed text-slate-500">
          Skip if this person already has an open lead. A second lead for somebody an agent is
          already working is a duplicate, not a new opportunity.
        </span>
      </label>
    </>
  )
}

function FieldBlock({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="mb-1 block text-xs font-medium text-slate-500">{label}</label>
      {children}
    </div>
  )
}

function previewFor(step: BuilderStep): string {
  switch (step.step_type) {
    case "send_message":
      return (step.step_config.text as string) || "no text yet"
    case "send_template":
      return (step.step_config.template_name as string) || "pick a template"
    case "wait":
      return `${step.step_config.amount ?? "?"} ${step.step_config.unit ?? ""}`
    case "condition":
      return `when ${step.step_config.subject ?? "?"}`
    case "wait_outcome": {
      const picked = readWaitOutcomes(step.step_config)
      if (picked.length === 0) return "choose what to wait for"
      return `${picked.join(" or ")}, up to ${step.step_config.amount ?? "?"} ${step.step_config.unit ?? ""}`
    }
    case "ab_split": {
      const vs = readVariantsLenient(step.step_config)
      return vs.map((v) => `${v.label || "?"} ${v.weight}%`).join(" / ") || "set the variants"
    }
    case "send_webhook":
      return (step.step_config.url as string) || "no url"
    case "send_catalog_item":
      return (step.step_config.retailer_id as string) || "pick a product"
    case "follow_gate":
      return (step.step_config.card_text as string) || "write the card message"
    case "create_lead": {
      const mode = (step.step_config.match_mode as string) ?? "word"
      if (mode === "ai") return "when AI says it is an enquiry"
      const words = Array.isArray(step.step_config.keywords) ? step.step_config.keywords : []
      return words.length > 0 ? `when message ${mode}: ${words.join(", ")}` : "for every message"
    }
    default:
      return ""
  }
}

// ------------------------------------------------------------
// Tree mutation helpers
// ------------------------------------------------------------

function insertAt(
  steps: BuilderStep[],
  parent: ParentScope,
  index: number,
  node: BuilderStep,
): BuilderStep[] {
  if (parent.kind === "root") {
    const copy = [...steps]
    copy.splice(index, 0, node)
    return copy
  }
  return steps.map((s) => {
    if (s.cid !== parent.parentCid || !s.branches) return s
    const list = [...(s.branches[parent.branch] ?? [])]
    list.splice(index, 0, node)
    return { ...s, branches: { ...s.branches, [parent.branch]: list } }
  })
}

function mapAtPath(
  steps: BuilderStep[],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep,
): BuilderStep[] {
  if (path.length === 0) return steps
  const head = path[0]
  const rest = path.slice(1)

  if (head.kind === "root") {
    return steps.map((s, i) => {
      if (i !== head.index) return s
      return rest.length === 0
        ? updater(s)
        : { ...s, branches: walkBranches(s.branches, rest, updater) }
    })
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s
    const bucket = s.branches[head.branch] ?? []
    const updated = bucket.map((child, i) => {
      if (i !== head.index) return child
      return rest.length === 0
        ? updater(child)
        : { ...child, branches: walkBranches(child.branches, rest, updater) }
    })
    return { ...s, branches: { ...s.branches, [head.branch]: updated } }
  })
}

function walkBranches(
  branches: BuilderStep["branches"],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep,
): BuilderStep["branches"] {
  if (!branches) return branches
  const head = path[0]
  if (head.kind !== "branch") return branches
  const bucket = branches[head.branch] ?? []
  const rest = path.slice(1)
  const updated = bucket.map((child, i) => {
    if (i !== head.index) return child
    return rest.length === 0
      ? updater(child)
      : { ...child, branches: walkBranches(child.branches, rest, updater) }
  })
  return { ...branches, [head.branch]: updated }
}

function removeAt(steps: BuilderStep[], path: StepPath): BuilderStep[] {
  if (path.length === 0) return steps
  const head = path[0]
  const rest = path.slice(1)
  if (head.kind === "root") {
    if (rest.length === 0) return steps.filter((_, i) => i !== head.index)
    return steps.map((s, i) =>
      i !== head.index ? s : { ...s, branches: removeFromBranches(s.branches, rest) },
    )
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s
    const bucket = s.branches[head.branch] ?? []
    const next =
      rest.length === 0
        ? bucket.filter((_, i) => i !== head.index)
        : bucket.map((child, i) =>
            i !== head.index
              ? child
              : { ...child, branches: removeFromBranches(child.branches, rest) },
          )
    return { ...s, branches: { ...s.branches, [head.branch]: next } }
  })
}

function removeFromBranches(
  branches: BuilderStep["branches"],
  path: StepPath,
): BuilderStep["branches"] {
  if (!branches) return branches
  const head = path[0]
  if (head.kind !== "branch") return branches
  const rest = path.slice(1)
  const bucket = branches[head.branch] ?? []
  const next =
    rest.length === 0
      ? bucket.filter((_, i) => i !== head.index)
      : bucket.map((child, i) =>
          i !== head.index
            ? child
            : { ...child, branches: removeFromBranches(child.branches, rest) },
        )
  return { ...branches, [head.branch]: next }
}

function moveAt(
  steps: BuilderStep[],
  path: StepPath,
  direction: -1 | 1,
): BuilderStep[] {
  if (path.length === 0) return steps
  const head = path[0]
  const rest = path.slice(1)
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction
    if (j < 0 || j >= arr.length) return arr
    const copy = [...arr]
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
    return copy
  }
  if (head.kind === "root") {
    if (rest.length === 0) return swap(steps, head.index)
    return steps.map((s, i) =>
      i !== head.index ? s : { ...s, branches: moveInBranches(s.branches, rest, direction) },
    )
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s
    const bucket = s.branches[head.branch] ?? []
    const next = rest.length === 0 ? swap(bucket, head.index) : bucket
    return { ...s, branches: { ...s.branches, [head.branch]: next } }
  })
}

function moveInBranches(
  branches: BuilderStep["branches"],
  path: StepPath,
  direction: -1 | 1,
): BuilderStep["branches"] {
  if (!branches) return branches
  const head = path[0]
  if (head.kind !== "branch") return branches
  const rest = path.slice(1)
  const bucket = branches[head.branch] ?? []
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction
    if (j < 0 || j >= arr.length) return arr
    const copy = [...arr]
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
    return copy
  }
  const next = rest.length === 0 ? swap(bucket, head.index) : bucket
  return { ...branches, [head.branch]: next }
}

// ------------------------------------------------------------
// Serialize builder tree → API payload (flattened shape)
// ------------------------------------------------------------

interface ApiStep {
  step_type: string
  step_config: Record<string, unknown>
  branches?: Record<string, ApiStep[]>
}

export function toApiSteps(steps: BuilderStep[]): ApiStep[] {
  return steps.map((s) => ({
    step_type: s.step_type,
    step_config: s.step_config,
    branches: s.branches
      ? Object.fromEntries(Object.entries(s.branches).map(([k, v]) => [k, toApiSteps(v ?? [])]))
      : undefined,
  }))
}

/**
 * Convert server-returned step tree (from loadStepsTree) into the
 * builder-local shape with client ids.
 */
export interface ServerStepNode {
  id: string
  step_type: string
  step_config: Record<string, unknown>
  branches: Record<string, ServerStepNode[]>
}

export function fromServerSteps(nodes: ServerStepNode[]): BuilderStep[] {
  return nodes.map((n) => ({
    cid: cid(),
    step_type: n.step_type as AutomationStepType,
    step_config: n.step_config ?? {},
    branches:
      n.step_type === "condition" || n.step_type === "wait_outcome"
        ? {
            yes: fromServerSteps(n.branches?.yes ?? []),
            no: fromServerSteps(n.branches?.no ?? []),
          }
        : n.step_type === "ab_split"
        ? Object.fromEntries(AB_BRANCH_KEYS.map((k) => [k, fromServerSteps(n.branches?.[k] ?? [])]).slice(0, AB_MAX_VARIANTS))
        : undefined,
  }))
}

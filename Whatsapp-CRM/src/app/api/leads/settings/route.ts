import { NextRequest, NextResponse } from "next/server"
import { requireRole, toErrorResponse } from "@/lib/auth/account"
import { auditCtx } from "@/lib/audit"
import { auditConfigChange } from "@/lib/audit/config-change"
import { prisma } from "@/lib/db"
import { DEFAULT_SIGNALS, normalizeMode, normalizeThreshold, sanitizeSignals } from "@/lib/leads/ai-signals"
import { DEFAULT_CLOSE_REASONS } from "@/lib/leads/close-reasons"

const VALID_SCORING_MODES = ["score", "quality", "both"] as const

type ListItem = { icon: string; label: string }

const DEFAULT_SCORE_OPTIONS: ListItem[] = [
  { icon: "🔥", label: "Hot" }, { icon: "🌡️", label: "Warm" }, { icon: "❄️", label: "Cold" },
]
const DEFAULT_NOT_CONNECTED: ListItem[] = [
  { icon: "📵", label: "Out of Coverage" }, { icon: "📳", label: "Busy" },
  { icon: "🔇", label: "Switched Off" }, { icon: "❌", label: "Invalid Number" },
]
const DEFAULT_CONNECTED: ListItem[] = [
  { icon: "🏢", label: "Visited" }, { icon: "📅", label: "Appointment Fixed" }, { icon: "🔄", label: "Follow-up" },
]
const DEFAULT_LEAD_SOURCES: ListItem[] = [
  { icon: "", label: "WhatsApp" }, { icon: "", label: "Instagram" }, { icon: "", label: "Facebook" }, { icon: "", label: "Telegram" },
  { icon: "🌐", label: "Website" }, { icon: "📣", label: "Campaign" },
  { icon: "🔗", label: "Referral" }, { icon: "👤", label: "Manual" },
  { icon: "📝", label: "Other" },
]

// Limits on the label lists a supervisor saves (security rule 3). Districts
// keep their own 200. An icon is an emoji or a small uploaded image (the
// picker reads the file as a data: URL); anything else is dropped, so no
// outside address is loaded on every Leads page.
const MAX_LIST_ITEMS = 50
const MAX_LABEL = 60
const MAX_ICON_TEXT = 16 // code points: one emoji with its skin-tone / joiner parts
const MAX_ICON_IMAGE = 100_000 // characters of a data: URL, about a 70 KB file
const LIST_KEYS = ["score_options", "call_not_connected_labels", "call_connected_labels", "close_enquiry_reasons", "lead_sources"] as const
const IMAGE_ICON = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/

function cutLabel(text: string): string {
  // Cut before Array.from so a huge string is never expanded whole.
  return Array.from(text.trim().slice(0, MAX_LABEL * 2)).slice(0, MAX_LABEL).join("").trim()
}

function cleanIcon(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : ""
  if (!s) return ""
  if (s.startsWith("data:")) return s.length <= MAX_ICON_IMAGE && IMAGE_ICON.test(s) ? s : ""
  if (s.length > MAX_ICON_TEXT * 2 || /[:/\\<>]/.test(s) || Array.from(s).length > MAX_ICON_TEXT) return ""
  return s
}

const LIST_NAMES: Record<(typeof LIST_KEYS)[number], string> = {
  score_options: "Score Levels",
  call_not_connected_labels: "Call Not Connected",
  call_connected_labels: "Call Connected",
  close_enquiry_reasons: "Close Reasons",
  lead_sources: "Sources",
}

/**
 * What is over a limit in the lists, as a message, or null. Refused rather
 * than cut: lists saved before these limits come back with every save, and
 * a quietly shortened label would stop matching the leads that carry it
 * (lead.score, lead.source).
 */
function listProblem(body: Record<string, unknown>): string | null {
  for (const key of LIST_KEYS) {
    const list = body[key]
    if (!Array.isArray(list)) continue
    const items = list.filter((v) =>
      typeof v === "string" ? v.trim() !== "" : !!v && typeof v === "object" && String((v as { label?: unknown }).label ?? "").trim() !== "")
    if (items.length > MAX_LIST_ITEMS) {
      return `${LIST_NAMES[key]} has ${items.length} items; the most is ${MAX_LIST_ITEMS}. Remove some and save again.`
    }
    for (const v of items) {
      const { icon, label } = (typeof v === "string" ? { label: v } : v) as { icon?: unknown; label?: unknown }
      const text = String(label ?? "").trim()
      if (text.length > MAX_LABEL && Array.from(text.slice(0, MAX_LABEL * 2 + 2)).length > MAX_LABEL) {
        return `In ${LIST_NAMES[key]}, “${cutLabel(text)}…” is longer than ${MAX_LABEL} characters. Shorten it and save again.`
      }
      if (typeof icon === "string" && icon.startsWith("data:image/") && icon.length > MAX_ICON_IMAGE) {
        return `The icon image for “${text}” is too big. Choose an image under 70 KB.`
      }
    }
  }
  return null
}

function normalise(raw: unknown, defaults: ListItem[]): ListItem[] {
  if (!Array.isArray(raw)) return defaults
  return raw.map((v) => {
    if (typeof v === "string") return { icon: "", label: v }
    if (v && typeof v === "object" && "label" in v) {
      // cleanIcon on read too: a link icon saved before the limits is never
      // handed to a screen that would load it (route.test.ts).
      return { icon: cleanIcon((v as { icon?: unknown }).icon), label: String((v as { label: unknown }).label) }
    }
    return { icon: "", label: String(v) }
  })
}

type RawRow = {
  auto_lead_creation: boolean
  scoring_mode: string
  sla_warn_hours: number | null
  sla_breach_hours: number | null
  score_options: unknown
  call_not_connected_labels: unknown
  call_connected_labels: unknown
  close_enquiry_reasons: unknown
  lead_sources: unknown
  districts?: unknown
  ai_lead_enabled: boolean | null
  ai_lead_signals: unknown
  ai_lead_rules: string | null
  ai_lead_exclusions: string | null
  ai_lead_threshold: string | null
  ai_lead_mode: string | null
  ai_judgement_mode: string | null
  new_lead_alert_enabled: boolean | null
  offer_enabled: boolean | null
  offer_seconds: number | null
  max_concurrent_chats: number | null
  ai_lead_min_messages: number | null
  ai_lead_recheck_hours: number | null
}

/**
 * The columns this route reads, for a database that predates them.
 *
 * ── Why this is memoised ────────────────────────────────────────────
 *
 * There are seventeen ALTER TABLE statements below and they used to run
 * on every request — awaited one after another, so seventeen round
 * trips to Postgres before the settings could even be read. The Leads
 * page asks for this on every load, and PATCH asks again on every save.
 *
 * `IF NOT EXISTS` makes each one a no-op, but a no-op is not free: it
 * is still a statement, still a round trip, and still asks for a lock
 * on a table the app is reading. Seventeen of them is most of what the
 * Leads page was waiting for.
 *
 * Whether a column exists cannot change while this process runs, so the
 * work happens once and every later caller waits on the same promise.
 * The per-account part stays per-request — see below.
 */
let schemaReady: Promise<void> | null = null

function ensureSchema(): Promise<void> {
  schemaReady ??= runMigrations().catch((err) => {
    // Do not leave the promise rejected: a single transient failure
    // would otherwise be replayed to every request for the lifetime of
    // the process. Clearing it lets the next caller try again.
    schemaReady = null
    throw err
  })
  return schemaReady
}

async function ensureColumns(accountId: string) {
  await ensureSchema()

  // This half is genuinely per-account and per-request: it guarantees
  // this account has a settings row to read. It is one upsert, not
  // seventeen statements, and it cannot be cached because a new account
  // can appear at any time.
  try {
    await prisma.leadSettings.upsert({
      where:  { account_id: accountId },
      update: {},
      create: { account_id: accountId },
    })
  } catch (err) {
    // Two first reads on a new account race to create the row; the loser
    // hits the unique account_id. The row exists either way, which is all
    // this needed (route.test.ts).
    if ((err as { code?: string })?.code !== "P2002") throw err
  }
}

async function runMigrations() {
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS close_enquiry_reasons JSONB
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS score_options JSONB
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS lead_sources JSONB
  `
  // Migration 167; read by name below, so defended like the others.
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS districts JSONB
  `
  // Same belt-and-braces as the columns above: the raw SELECT below
  // names these, so a deployment that has not run migration 095 yet
  // would fail the whole settings read rather than default them.
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS sla_warn_hours INTEGER NOT NULL DEFAULT 24
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS sla_breach_hours INTEGER NOT NULL DEFAULT 72
  `
  // Migration 097's columns, defended the same way. This route reads
  // them by name, so a VPS that has pulled the code but not yet run the
  // migration would 500 on the whole settings screen rather than on the
  // one section that is genuinely missing.
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_enabled BOOLEAN NOT NULL DEFAULT false
  `
  await prisma.$executeRaw`ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_signals JSONB`
  await prisma.$executeRaw`ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_rules TEXT`
  await prisma.$executeRaw`ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_exclusions TEXT`
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_threshold TEXT NOT NULL DEFAULT 'balanced'
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_mode TEXT NOT NULL DEFAULT 'suggest'
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_judgement_mode TEXT NOT NULL DEFAULT 'off'
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS new_lead_alert_enabled BOOLEAN NOT NULL DEFAULT true
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS offer_enabled BOOLEAN NOT NULL DEFAULT false
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS offer_seconds INTEGER NOT NULL DEFAULT 60
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS max_concurrent_chats INTEGER NOT NULL DEFAULT 3
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_min_messages INTEGER NOT NULL DEFAULT 2
  `
  await prisma.$executeRaw`
    ALTER TABLE lead_settings ADD COLUMN IF NOT EXISTS ai_lead_recheck_hours INTEGER NOT NULL DEFAULT 6
  `
}

/** The AI half of the payload, shaped the same on both GET and PATCH so
 *  the settings screen can trust one response to be the whole truth. */
function aiLeadPayload(row: RawRow | undefined) {
  return {
    ai_lead_enabled:       row?.ai_lead_enabled === true,
    // No stored list means never configured, not "none ticked" — a
    // fresh account should see the four that are a signal everywhere,
    // not an empty checklist that detects nothing.
    ai_lead_signals:       Array.isArray(row?.ai_lead_signals)
                             ? sanitizeSignals(row?.ai_lead_signals)
                             : DEFAULT_SIGNALS,
    ai_lead_rules:         row?.ai_lead_rules ?? "",
    ai_lead_exclusions:    row?.ai_lead_exclusions ?? "",
    ai_lead_threshold:     normalizeThreshold(row?.ai_lead_threshold),
    ai_lead_mode:          normalizeMode(row?.ai_lead_mode),
    ai_judgement_mode:     normalizeJudgementMode(row?.ai_judgement_mode),
    // Default on. An account that has never opened this screen should
    // still be told when an enquiry is sitting unclaimed — the alert
    // exists because that is the thing with a clock running on it.
    new_lead_alert_enabled: row?.new_lead_alert_enabled !== false,
    offer_enabled:         row?.offer_enabled === true,
    offer_seconds:         row?.offer_seconds ?? 60,
    max_concurrent_chats:  row?.max_concurrent_chats ?? 3,
    ai_lead_min_messages:  row?.ai_lead_min_messages ?? 2,
    ai_lead_recheck_hours: row?.ai_lead_recheck_hours ?? 6,
  }
}

/**
 * off | observe | act, and anything else is off.
 *
 * Defaulting an unreadable value to 'off' rather than 'observe' is
 * deliberate. This setting costs money on every handover and, at 'act',
 * changes what customers are told — so a corrupted or half-migrated row
 * has to fail into doing nothing.
 */
function normalizeJudgementMode(value: unknown): string {
  return value === "observe" || value === "act" ? value : "off"
}

export async function GET() {
  try {
    const ctx = await requireRole("agent")
    await ensureColumns(ctx.accountId)

    const rows = await prisma.$queryRaw<RawRow[]>`
      SELECT auto_lead_creation,
             scoring_mode,
             sla_warn_hours,
             sla_breach_hours,
             score_options,
             call_not_connected_labels,
             call_connected_labels,
             close_enquiry_reasons,
             lead_sources,
             districts,
             ai_lead_enabled,
             ai_lead_signals,
             ai_lead_rules,
             ai_lead_exclusions,
             ai_lead_threshold,
             ai_lead_mode,
             ai_lead_min_messages,
             ai_lead_recheck_hours,
             ai_judgement_mode,
             new_lead_alert_enabled,
             offer_enabled,
             offer_seconds,
             max_concurrent_chats
      FROM   lead_settings
      WHERE  account_id = ${ctx.accountId}::uuid
      LIMIT  1
    `
    const row = rows[0]

    return NextResponse.json({
      auto_lead_creation:        row?.auto_lead_creation   ?? false,
      scoring_mode:              row?.scoring_mode         ?? "score",
      sla_warn_hours:            row?.sla_warn_hours       ?? 24,
      sla_breach_hours:          row?.sla_breach_hours     ?? 72,
      score_options:             normalise(row?.score_options,             DEFAULT_SCORE_OPTIONS),
      call_not_connected_labels: normalise(row?.call_not_connected_labels, DEFAULT_NOT_CONNECTED),
      call_connected_labels:     normalise(row?.call_connected_labels,     DEFAULT_CONNECTED),
      close_enquiry_reasons:     normalise(row?.close_enquiry_reasons,     DEFAULT_CLOSE_REASONS),
      lead_sources:              normalise(row?.lead_sources,              DEFAULT_LEAD_SOURCES),
      // The business's own areas; none set means free text on the lead.
      districts:                 normalise(row?.districts,                 []),
      ...aiLeadPayload(row),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/** The settings PATCH accepts — the audit log names which were sent. */
const LEAD_SETTING_KEYS = [
  "ai_judgement_mode", "ai_lead_enabled", "ai_lead_exclusions", "ai_lead_min_messages", "ai_lead_mode",
  "ai_lead_recheck_hours", "ai_lead_rules", "ai_lead_signals", "ai_lead_threshold", "auto_lead_creation",
  "call_connected_labels", "call_not_connected_labels", "close_enquiry_reasons", "lead_sources",
  "districts", "max_concurrent_chats", "new_lead_alert_enabled", "offer_enabled", "offer_seconds", "score_options",
  "scoring_mode", "sla_breach_hours", "sla_warn_hours",
] as const

export async function PATCH(req: NextRequest) {
  try {
    const ctx = await requireRole("supervisor")
    const body = await req.json().catch(() => null)
    if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    const problem = listProblem(body)
    if (problem) return NextResponse.json({ error: problem }, { status: 400 })

    await ensureColumns(ctx.accountId)

    // ── ORM fields ─────────────────────────────────────────────────────────────
    const ormData: {
      auto_lead_creation?: boolean
      scoring_mode?: string
      sla_warn_hours?: number
      sla_breach_hours?: number
    } = {}

    // Clamped rather than rejected. These come from a slider, and a
    // value outside the range is a mis-drag, not an attack; the useful
    // response is the nearest sane number. 0 is meaningful — it is how
    // an account turns the marking off — so the floor is 0, not 1.
    const hours = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v)
        ? Math.min(24 * 30, Math.max(0, Math.round(v)))
        : undefined

    const warn = hours(body.sla_warn_hours)
    if (warn !== undefined) ormData.sla_warn_hours = warn
    const breach = hours(body.sla_breach_hours)
    if (breach !== undefined) ormData.sla_breach_hours = breach

    // A breach that fires before the warning is a warning nobody sees.
    if (
      ormData.sla_warn_hours !== undefined &&
      ormData.sla_breach_hours !== undefined &&
      ormData.sla_breach_hours > 0 &&
      ormData.sla_breach_hours < ormData.sla_warn_hours
    ) {
      return NextResponse.json(
        { error: "The overdue threshold has to be at least as long as the warning one." },
        { status: 400 },
      )
    }

    if (typeof body.auto_lead_creation === "boolean") {
      ormData.auto_lead_creation = body.auto_lead_creation
    }
    if (body.scoring_mode !== undefined) {
      if (!VALID_SCORING_MODES.includes(body.scoring_mode)) {
        return NextResponse.json({ error: "Invalid scoring_mode" }, { status: 400 })
      }
      ormData.scoring_mode = body.scoring_mode
    }

    await prisma.leadSettings.upsert({
      where:  { account_id: ctx.accountId },
      update: ormData,
      create: { account_id: ctx.accountId, ...ormData },
    })

    // ── JSON columns via raw SQL ────────────────────────────────────────────────
    function toListItems(raw: unknown[], max = MAX_LIST_ITEMS): ListItem[] {
      return raw
        .slice(0, max * 4)
        .map((v) => {
          if (typeof v === "string" && v.trim()) return { icon: "", label: cutLabel(v) }
          if (v && typeof v === "object" && "label" in v) {
            const label = cutLabel(String((v as { label: unknown }).label))
            if (!label) return null
            return { icon: cleanIcon((v as { icon?: unknown }).icon), label }
          }
          return null
        })
        .filter((v): v is ListItem => v !== null)
        .slice(0, max)
    }

    if (Array.isArray(body.score_options)) {
      const opts = toListItems(body.score_options as unknown[])
      if (opts.length > 0) {
        await prisma.$executeRaw`
          UPDATE lead_settings
          SET    score_options = ${JSON.stringify(opts)}::jsonb
          WHERE  account_id = ${ctx.accountId}::uuid
        `
      }
    }

    if (Array.isArray(body.call_not_connected_labels)) {
      const labels = toListItems(body.call_not_connected_labels as unknown[])
      if (labels.length > 0) {
        await prisma.$executeRaw`
          UPDATE lead_settings
          SET    call_not_connected_labels = ${JSON.stringify(labels)}::jsonb
          WHERE  account_id = ${ctx.accountId}::uuid
        `
      }
    }

    if (Array.isArray(body.call_connected_labels)) {
      const labels = toListItems(body.call_connected_labels as unknown[])
      if (labels.length > 0) {
        await prisma.$executeRaw`
          UPDATE lead_settings
          SET    call_connected_labels = ${JSON.stringify(labels)}::jsonb
          WHERE  account_id = ${ctx.accountId}::uuid
        `
      }
    }

    if (Array.isArray(body.close_enquiry_reasons)) {
      const reasons = toListItems(body.close_enquiry_reasons as unknown[])
      await prisma.$executeRaw`
        UPDATE lead_settings
        SET    close_enquiry_reasons = ${JSON.stringify(reasons)}::jsonb
        WHERE  account_id = ${ctx.accountId}::uuid
      `
    }

    if (Array.isArray(body.lead_sources)) {
      const sources = toListItems(body.lead_sources as unknown[])
      await prisma.$executeRaw`
        UPDATE lead_settings
        SET    lead_sources = ${JSON.stringify(sources)}::jsonb
        WHERE  account_id = ${ctx.accountId}::uuid
      `
    }

    if (Array.isArray(body.districts)) {
      // Short names, at most 200 of them: a list somebody picks from.
      const seen = new Set<string>()
      const districts = toListItems(body.districts as unknown[], 2000)
        .map((d) => ({ icon: "", label: d.label }))
        .filter((d) => {
          const k = d.label.toLowerCase()
          if (seen.has(k)) return false
          seen.add(k)
          return true
        })
        .slice(0, 200)
      await prisma.$executeRaw`
        UPDATE lead_settings
        SET    districts = ${JSON.stringify(districts)}::jsonb
        WHERE  account_id = ${ctx.accountId}::uuid
      `
    }

    // ── What counts as a lead, in this account's words ──────────────────────────
    //
    // Raw SQL for the same reason the lists above use it: these columns
    // are added by ensureColumns at runtime, so a client generated
    // before migration 097 still writes them correctly.

    if (typeof body.ai_lead_enabled === "boolean") {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_enabled = ${body.ai_lead_enabled}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }

    if (Array.isArray(body.ai_lead_signals)) {
      // Filtered to keys this build knows. A stored key nothing defines
      // would become an instruction with no text behind it.
      const signals = sanitizeSignals(body.ai_lead_signals)
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_signals = ${JSON.stringify(signals)}::jsonb
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }

    // Free text, and long enough for a real paragraph — this is where an
    // account says what its own business counts, and a cramped box is
    // how that ends up being one word.
    if (typeof body.ai_lead_rules === "string") {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_rules = ${body.ai_lead_rules.slice(0, 4000)}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    if (typeof body.ai_lead_exclusions === "string") {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_exclusions = ${body.ai_lead_exclusions.slice(0, 4000)}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }

    if (body.ai_lead_threshold !== undefined) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_threshold = ${normalizeThreshold(body.ai_lead_threshold)}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    if (body.ai_lead_mode !== undefined) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_mode = ${normalizeMode(body.ai_lead_mode)}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    if (body.ai_judgement_mode !== undefined) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_judgement_mode = ${normalizeJudgementMode(body.ai_judgement_mode)}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    // Clamped, not rejected, same as the SLA hours above: these come
    // from number inputs and a value outside the range is a typo.
    const clamp = (v: unknown, lo: number, hi: number): number | null =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : null

    if (typeof body.new_lead_alert_enabled === "boolean") {
      await prisma.$executeRaw`
        UPDATE lead_settings SET new_lead_alert_enabled = ${body.new_lead_alert_enabled}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }

    if (typeof body.offer_enabled === "boolean") {
      await prisma.$executeRaw`
        UPDATE lead_settings SET offer_enabled = ${body.offer_enabled}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    // Clamped rather than rejected, like the SLA hours: these come from
    // number inputs and a value outside the range is a typo, not an
    // attack. The floor of 15 seconds is real though — below it an
    // agent cannot finish the sentence they are typing, and the offer
    // becomes a thing that flickers past rather than one they answer.
    const offerSeconds = clamp(body.offer_seconds, 15, 600)
    if (offerSeconds !== null) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET offer_seconds = ${offerSeconds}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    const maxChats = clamp(body.max_concurrent_chats, 1, 10)
    if (maxChats !== null) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET max_concurrent_chats = ${maxChats}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }


    const minMessages = clamp(body.ai_lead_min_messages, 1, 20)
    if (minMessages !== null) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_min_messages = ${minMessages}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }
    // 0 means "check every time", which is a real choice for a low
    // volume account, so the floor is 0 rather than 1.
    const recheck = clamp(body.ai_lead_recheck_hours, 0, 24 * 30)
    if (recheck !== null) {
      await prisma.$executeRaw`
        UPDATE lead_settings SET ai_lead_recheck_hours = ${recheck}
        WHERE account_id = ${ctx.accountId}::uuid
      `
    }

    // ── Return persisted state ──────────────────────────────────────────────────
    const rows = await prisma.$queryRaw<RawRow[]>`
      SELECT auto_lead_creation,
             scoring_mode,
             score_options,
             call_not_connected_labels,
             call_connected_labels,
             close_enquiry_reasons,
             lead_sources,
             districts,
             ai_lead_enabled,
             ai_lead_signals,
             ai_lead_rules,
             ai_lead_exclusions,
             ai_lead_threshold,
             ai_lead_mode,
             ai_lead_min_messages,
             ai_lead_recheck_hours,
             ai_judgement_mode,
             new_lead_alert_enabled,
             offer_enabled,
             offer_seconds,
             max_concurrent_chats
      FROM   lead_settings
      WHERE  account_id = ${ctx.accountId}::uuid
      LIMIT  1
    `
    const row = rows[0]

    // Which settings were sent — rules and lists are not copied into the log.
    await auditConfigChange(auditCtx(req, ctx), "config.lead_settings_changed", {
      area: "lead_settings",
      fields: LEAD_SETTING_KEYS.filter((k) => body[k] !== undefined),
    })

    return NextResponse.json({
      auto_lead_creation:        row?.auto_lead_creation   ?? false,
      scoring_mode:              row?.scoring_mode         ?? "score",
      score_options:             normalise(row?.score_options,             DEFAULT_SCORE_OPTIONS),
      call_not_connected_labels: normalise(row?.call_not_connected_labels, DEFAULT_NOT_CONNECTED),
      call_connected_labels:     normalise(row?.call_connected_labels,     DEFAULT_CONNECTED),
      close_enquiry_reasons:     normalise(row?.close_enquiry_reasons,     DEFAULT_CLOSE_REASONS),
      lead_sources:              normalise(row?.lead_sources,              DEFAULT_LEAD_SOURCES),
      // The business's own areas; none set means free text on the lead.
      districts:                 normalise(row?.districts,                 []),
      ...aiLeadPayload(row),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

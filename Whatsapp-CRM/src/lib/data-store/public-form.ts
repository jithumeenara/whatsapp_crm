/**
 * "Get Data" — a table's public web form: its settings and the rules for
 * what a stranger's submission may contain. Pure and client-safe, so the
 * settings panel, the public page and the server read one definition.
 *
 * ── What the form never does ────────────────────────────────────────
 *
 * It never shows a row, only takes one. It never attaches a submission
 * to a customer on the strength of a phone number somebody typed — a
 * stranger could otherwise file a record under anybody's name, and the
 * assistant would then tell that person they were registered. A row is
 * linked to a customer only through a personal link the business sent
 * them, which is signed (see public-form-server.ts).
 */

import { DEFAULT_BRAND, parseBrand, parseRules, type FormBrand, type FormRules } from './form-logic'
import { DEFAULT_GROUP, parseConfirm, parseGroup, type FormConfirm, type FormGroup } from './form-group'
import {
  DEFAULT_LANGUAGES,
  LEGACY_LANGUAGES,
  parseCopy,
  parseLanguages,
  type FormCopy,
  type FormLanguages,
} from './form-i18n'

export const WEB_FORM_FIELD_TYPES: ReadonlySet<string> = new Set([
  'text',
  'textarea',
  'number',
  'date',
  'time',
  'email',
  'phone',
  'url',
  'select',
  'radio',
  'boolean',
])

/** Shown on the form but hold no answer: a heading that splits a long
 *  form into parts, the way a paper form does. */
export const WEB_FORM_DISPLAY_TYPES: ReadonlySet<string> = new Set(['section_header'])

/** One question as the public page gets it — everything it needs to ask
 *  well, nothing about the table beyond that. */
export interface PublicFormField {
  key: string
  label: string
  type: string
  required: boolean
  options?: string[]
  /** Every option comes from a schedule that has ended: nothing can be
   *  chosen until new dates are added (schedule-dates.ts). */
  none_open?: boolean
  placeholder?: string
  help?: string
  /** Numbers. */
  min?: number
  max?: number
  /** Text. */
  minLength?: number
  maxLength?: number
  /** The column's own name when `label` is a heading set on the form;
   *  checks such as "is this an ID number?" read both. */
  columnLabel?: string
  /** Choices only: how they are shown. Unset = cards up to 6, else a dropdown. */
  display?: ChoiceDisplay
}

/** Cards (two across), a list (one per line) or a searchable dropdown. */
export type ChoiceDisplay = 'cards' | 'list' | 'dropdown'
export const CHOICE_DISPLAYS: readonly ChoiceDisplay[] = ['cards', 'list', 'dropdown']

function parseChoiceDisplay(raw: unknown, fieldKeys?: readonly string[]): Record<string, ChoiceDisplay> {
  const out: Record<string, ChoiceDisplay> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
    if (k.length > 100 || (fieldKeys && !fieldKeys.includes(k))) continue
    if (CHOICE_DISPLAYS.includes(v as ChoiceDisplay)) out[k] = v as ChoiceDisplay
  }
  return out
}

/** The question's own words on the form, per field; the column keeps its name. */
function parseLabels(raw: unknown, fieldKeys?: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
    if (k.length > 100 || (fieldKeys && !fieldKeys.includes(k))) continue
    const t = text(v, 200)
    if (t) out[k] = t
  }
  return out
}

export interface TableFormConfig {
  enabled: boolean
  /** Heading on the form; the table's name when empty. */
  title: string | null
  /** A paragraph under the heading. */
  intro: string | null
  /** Fields shown, in order. Empty = every field a web form can hold. */
  field_keys: string[]
  /** Shown after submitting. */
  success_message: string | null
  /** ISO time after which the form says it is closed. */
  closes_at: string | null
  /** Stop taking answers after this many. */
  max_responses: number | null
  /** With a personal link: one answer per customer. */
  one_per_person: boolean
  /** When set, a tick box with this text must be ticked (consent to
   *  store their details — India's DPDP Act asks for exactly this). */
  consent_text: string | null
  /** Only people sent a personal link can answer. */
  personal_only: boolean
  /** Logo, name, tagline, colour, contact details. */
  brand: FormBrand
  /** Filter / fill / show-if set by hand, per question (lib/data-store/form-logic). */
  rules: FormRules
  /** Also link fields the names imply (month → programme → dates), with
   *  no setup. On unless switched off. */
  auto_link: boolean
  /** Optional: some questions once, the rest per person (form-group.ts). */
  group: FormGroup
  /** WhatsApp confirmation to the person who filled the form (all names). */
  confirm_submitter: FormConfirm | null
  /** WhatsApp confirmation to each person, on their own number. */
  confirm_person: FormConfirm | null
  /** Per choice question: cards, list or dropdown. Missing = automatic. */
  choice_display: Record<string, ChoiceDisplay>
  /** Per question: the heading the form shows instead of the column name. */
  labels: Record<string, string>
  /** The language the questions are written in, and the others offered. */
  languages: FormLanguages
  /** The business's translations, per language (form-i18n.ts). */
  copy: FormCopy
  /** Optional: a full confirmation after submitting (see ConfirmPage). */
  confirm_page: ConfirmPage
}

/**
 * What the person sees after submitting, when the business switches it on:
 * the answers asked once, the people added, the reference and time, and a
 * button to save or print it. Off = the short thank-you, as before.
 */
export interface ConfirmPage {
  enabled: boolean
  /** Heading; the form's own words in the reader's language when empty. */
  title: string | null
  /** Questions asked once, shown in the summary card. */
  summary_keys: string[]
  /** Per-person questions, shown as columns of the people list. */
  person_keys: string[]
  show_time: boolean
  allow_print: boolean
  /** Shown before the reference ("REG" → REG-7K2M-9QXD-R5TB). */
  ref_prefix: string | null
  /** A PDF made on the server, from a signed link that expires. Off unless switched on. */
  allow_pdf?: boolean
  /** A public page where a person finds this confirmation again from their
   *  reference and the last 4 digits of the phone number they gave. Off unless switched on. */
  lookup?: boolean
}

export const DEFAULT_CONFIRM_PAGE: ConfirmPage = {
  enabled: false,
  title: null,
  summary_keys: [],
  person_keys: [],
  show_time: true,
  allow_print: true,
  ref_prefix: null,
}

function parseConfirmPage(raw: unknown, fieldKeys?: readonly string[]): ConfirmPage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_CONFIRM_PAGE }
  const r = raw as Record<string, unknown>
  const keys = (v: unknown) =>
    Array.from(new Set((Array.isArray(v) ? v : []).filter((k): k is string => typeof k === 'string' && k.length <= 100)))
      .filter((k) => !fieldKeys || fieldKeys.includes(k))
      .slice(0, 30)
  const prefix = typeof r.ref_prefix === 'string' ? r.ref_prefix.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) : ''
  return {
    enabled: r.enabled === true,
    title: text(r.title, 120),
    summary_keys: keys(r.summary_keys),
    person_keys: keys(r.person_keys),
    show_time: r.show_time !== false,
    allow_print: r.allow_print !== false,
    ref_prefix: prefix || null,
    // Only written when on: unset reads as off.
    ...(r.allow_pdf === true ? { allow_pdf: true } : {}),
    ...(r.lookup === true ? { lookup: true } : {}),
  }
}

/** The reference as the person sees it: the business's prefix, then the code. */
export function displayRef(ref: string, prefix: string | null | undefined): string {
  return prefix ? `${prefix}-${ref}` : ref
}

export const EMPTY_FORM_CONFIG: TableFormConfig = {
  enabled: false,
  title: null,
  intro: null,
  field_keys: [],
  success_message: null,
  closes_at: null,
  max_responses: null,
  one_per_person: false,
  consent_text: null,
  personal_only: false,
  brand: DEFAULT_BRAND,
  rules: {},
  auto_link: true,
  group: DEFAULT_GROUP,
  confirm_submitter: null,
  confirm_person: null,
  choice_display: {},
  labels: {},
  languages: DEFAULT_LANGUAGES,
  copy: {},
  confirm_page: DEFAULT_CONFIRM_PAGE,
}

export const DEFAULT_CONSENT =
  'I agree that my details may be stored and used to contact me about this.'

function text(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null
  const t = raw.replace(/\r\n/g, '\n').trim().slice(0, max)
  return t || null
}

/** Reads stored or submitted settings safely. `fieldKeys` — the table's
 *  fields in their order — drops fields the table no longer has, and
 *  gives the order rules are checked against (a rule may only look at a
 *  question that comes before it). */
export function parseFormConfig(raw: unknown, fieldKeys?: readonly string[]): TableFormConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_FORM_CONFIG }
  const r = raw as Record<string, unknown>

  const keys = Array.isArray(r.field_keys)
    ? Array.from(new Set(r.field_keys.filter((k): k is string => typeof k === 'string' && k.length <= 100)))
        .filter((k) => !fieldKeys || fieldKeys.includes(k))
        .slice(0, 100)
    : []

  let closes: string | null = null
  if (typeof r.closes_at === 'string' && r.closes_at) {
    const d = new Date(r.closes_at)
    if (!Number.isNaN(d.getTime())) closes = d.toISOString()
  }

  const max =
    typeof r.max_responses === 'number' && Number.isFinite(r.max_responses) && r.max_responses >= 1
      ? Math.min(100_000, Math.floor(r.max_responses))
      : null

  // A form saved before languages could be chosen keeps its English / Malayalam switch.
  const languages = 'languages' in r ? parseLanguages(r.languages) : { ...LEGACY_LANGUAGES, extra: [...LEGACY_LANGUAGES.extra] }

  return {
    enabled: r.enabled === true,
    title: text(r.title, 120),
    intro: text(r.intro, 1000),
    field_keys: keys,
    success_message: text(r.success_message, 500),
    closes_at: closes,
    max_responses: max,
    one_per_person: r.one_per_person === true,
    consent_text: text(r.consent_text, 500),
    personal_only: r.personal_only === true,
    brand: parseBrand(r.brand),
    rules: parseRules(r.rules, keys.length ? keys : (fieldKeys ?? [])),
    auto_link: r.auto_link !== false,
    group: parseGroup(r.group, fieldKeys),
    confirm_submitter: parseConfirm(r.confirm_submitter, fieldKeys),
    confirm_person: parseConfirm(r.confirm_person, fieldKeys),
    choice_display: parseChoiceDisplay(r.choice_display, fieldKeys),
    labels: parseLabels(r.labels, fieldKeys),
    languages,
    copy: parseCopy(r.copy),
    confirm_page: parseConfirmPage(r.confirm_page, fieldKeys),
  }
}

/** The fields a form shows, in the order the settings give. */
export function formFieldOrder<T extends { field_key: string; field_type: string }>(
  fields: readonly T[],
  config: Pick<TableFormConfig, 'field_keys'>,
): T[] {
  const usable = fields.filter(
    (f) => WEB_FORM_FIELD_TYPES.has(f.field_type) || WEB_FORM_DISPLAY_TYPES.has(f.field_type),
  )
  if (config.field_keys.length === 0) return usable
  const byKey = new Map(usable.map((f) => [f.field_key, f]))
  return config.field_keys.map((k) => byKey.get(k)).filter((f): f is T => !!f)
}

export type FormState =
  | { open: true }
  | { open: false; reason: 'off' | 'closed' | 'full' }

export function formState(
  config: TableFormConfig,
  responses: number,
  now: Date = new Date(),
): FormState {
  if (!config.enabled) return { open: false, reason: 'off' }
  if (config.closes_at && new Date(config.closes_at).getTime() <= now.getTime()) {
    return { open: false, reason: 'closed' }
  }
  if (config.max_responses !== null && responses >= config.max_responses) {
    return { open: false, reason: 'full' }
  }
  return { open: true }
}

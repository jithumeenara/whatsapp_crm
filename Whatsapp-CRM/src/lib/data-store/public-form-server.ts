/**
 * The server half of the public "Get Data" form: finding a form by its
 * link, the two signatures that keep it honest, and checking what a
 * stranger sent against what the table declares.
 *
 * ── The two signatures ──────────────────────────────────────────────
 *
 * A personal link (`?c=`) says "this is the customer the business sent
 * it to". It is an HMAC over the table and the contact with the server's
 * secret, so it cannot be made up, and it cannot be moved to another
 * table. Only it attaches a submission to a customer.
 *
 * A render ticket is stamped on the page when it is served and checked
 * when it is submitted. A person takes more than a few seconds to fill
 * in a form; a script posting straight at the endpoint has no ticket, or
 * one that is a moment old. Together with a hidden honeypot field and a
 * per-address limit this keeps the form free of junk without a CAPTCHA,
 * which would mean loading a third party's script onto the page.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db'
import { resolveFormFields, validateValues, type RegistrationField } from '@/lib/ai/registration'
import {
  formFieldOrder,
  parseFormConfig,
  WEB_FORM_DISPLAY_TYPES,
  type PublicFormField,
  type TableFormConfig,
} from './public-form'
import { getFieldConfig, type FieldConfig } from './types'
import { groupActive } from './form-group'
import { copySources, type CopySource } from './form-i18n'
import {
  BRAND_COLORS,
  columnsNeeded,
  effectiveRules,
  fillValue,
  uniquenessOf,
  isShown,
  optionsFor,
  type Answers,
  type FormLookups,
  type FormRules,
  type FormSource,
} from './form-logic'
import { isSensitiveField } from './record-alert'
import { rowEnded, scheduleDateKeys, todayIn } from './schedule-dates'
import { businessTimezone } from '@/lib/ai/human-date'

const TICKET_MIN_MS = 3_000
const TICKET_MAX_MS = 12 * 60 * 60_000

function secret(): string {
  const value = process.env.NEXTAUTH_SECRET ?? process.env.ENCRYPTION_KEY
  if (!value) throw new Error('No signing secret is configured.')
  return value
}

function hmac(label: string, body: string): string {
  return crypto.createHmac('sha256', secret()).update(`${label}:${body}`).digest('base64url').slice(0, 32)
}

/** Signs a value for this module's signed links (the same server key as the personal link and ticket). */
export function signFormValue(label: string, body: string): string {
  return hmac(label, body)
}

/** Equal signatures, compared in constant time. */
export function sameSignature(a: string, b: string): boolean {
  return same(a, b)
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const FORM_TOKEN = /^[A-Za-z0-9_-]{40,64}$/

/** The unguessable part of a form's link: 256 random bits. */
export function newFormToken(): string {
  return crypto.randomBytes(32).toString('base64url')
}

export function signPersonalLink(tableId: string, contactId: string): string {
  return `${contactId}.${hmac('data-form-personal/v1', `${tableId}:${contactId}`)}`
}

export function verifyPersonalLink(tableId: string, value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string' || value.length > 120) return null
  const [contactId, signature] = value.split('.')
  if (!contactId || !signature || !UUID.test(contactId)) return null
  try {
    return same(signature, hmac('data-form-personal/v1', `${tableId}:${contactId}`)) ? contactId : null
  } catch {
    return null
  }
}

export function issueRenderTicket(formToken: string, now = Date.now()): string {
  return `${now}.${hmac('data-form-ticket/v1', `${formToken}:${now}`)}`
}

export function checkRenderTicket(
  formToken: string,
  ticket: unknown,
  now = Date.now(),
): 'ok' | 'too_fast' | 'expired' | 'invalid' {
  if (typeof ticket !== 'string' || ticket.length > 80) return 'invalid'
  const [stamp, signature] = ticket.split('.')
  if (!/^\d{12,14}$/.test(stamp ?? '') || !signature) return 'invalid'
  try {
    if (!same(signature, hmac('data-form-ticket/v1', `${formToken}:${stamp}`))) return 'invalid'
  } catch {
    return 'invalid'
  }
  const age = now - Number(stamp)
  if (age < TICKET_MIN_MS) return 'too_fast'
  if (age > TICKET_MAX_MS) return 'expired'
  return 'ok'
}

export interface PublicFormBrand {
  name: string | null
  tagline: string | null
  /** Hex, from BRAND_COLORS only. */
  color: string
  logoUrl: string | null
  contact: { phone: string | null; email: string | null; website: string | null; address: string | null } | null
}

export interface PublicForm {
  tableId: string
  accountId: string
  tableName: string
  businessName: string | null
  brand: PublicFormBrand
  config: TableFormConfig
  fields: PublicFormField[]
  lookups: FormLookups
  responses: number
}

/** Columns that may travel to a stranger's browser to drive a dropdown
 *  or fill a question. Never contact details, identity numbers, secrets
 *  or files — if a rule names one, that rule simply does nothing. */
function lookupColumnAllowed(f: { field_key: string; label: string; field_type: string }): boolean {
  if (['password', 'hidden', 'signature', 'phone', 'email', 'file', 'image', 'section_header', 'html_block'].includes(f.field_type)) return false
  return !isSensitiveField(f)
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(cellText).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    const v = value as { label?: unknown; name?: unknown; value?: unknown }
    return cellText(v.label ?? v.name ?? v.value ?? '')
  }
  return String(value).trim().slice(0, 500)
}

export type { FormSource } from './form-logic'

/** For the settings panel: each dropdown fed by another table, and the
 *  columns of that table a rule may safely use. */
export async function describeSources(
  accountId: string,
  fields: ReadonlyArray<{ field_key: string; field_type: string; options: unknown }>,
): Promise<FormSource[]> {
  const out: FormSource[] = []
  // Several dropdowns usually read the same table; read it once.
  const tables = new Map<string, Promise<{ name: string; fields: { field_key: string; label: string; field_type: string }[]; rows: Record<string, unknown>[] } | null>>()
  const load = (tableId: string) => {
    if (!tables.has(tableId)) {
      tables.set(
        tableId,
        (async () => {
          const source = await prisma.dataTable.findFirst({
            where: { id: tableId, account_id: accountId },
            select: {
              name: true,
              fields: { orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }], select: { field_key: true, label: true, field_type: true } },
            },
          })
          if (!source) return null
          const records = await prisma.dataRecord.findMany({
            where: { table_id: tableId, account_id: accountId },
            select: { data: true },
            take: 1000,
          })
          const rows = records.map((r) => (r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : {}))
          return { name: source.name, fields: source.fields, rows }
        })(),
      )
    }
    return tables.get(tableId)!
  }
  for (const f of fields) {
    if (f.field_type !== 'select' && f.field_type !== 'radio') continue
    const cfg = getFieldConfig(f.options as FieldConfig | null)
    if (!cfg.source_table_id || !cfg.source_field_key) continue
    const source = await load(cfg.source_table_id)
    if (!source) continue
    const columns = source.fields.filter(lookupColumnAllowed).map((c) => ({ key: c.field_key, label: c.label }))
    if (!columns.some((c) => c.key === cfg.source_field_key)) continue
    out.push({
      field_key: f.field_key,
      table_name: source.name,
      option_column: cfg.source_field_key,
      columns,
      uniqueness: uniquenessOf(source.rows, cfg.source_field_key),
    })
  }
  return out
}

/** Keeps only rules whose columns exist in, and may be read from, the
 *  source table they point at. */
export function rulesWithinSources(rules: FormRules, sources: FormSource[]): FormRules {
  const byField = new Map(sources.map((s) => [s.field_key, new Set(s.columns.map((c) => c.key))]))
  const out: FormRules = {}
  for (const [key, rule] of Object.entries(rules)) {
    const next = { ...rule }
    if (next.filter && !byField.get(key)?.has(next.filter.match_column)) next.filter = null
    if (next.fill && !byField.get(next.fill.from_field)?.has(next.fill.column)) next.fill = null
    if (next.filter || next.fill || next.show_if) out[key] = next
  }
  return out
}

/**
 * The rows each smart dropdown needs, read from its source table in the
 * form's own account, cut down to the columns the rules use.
 */
async function buildLookups(
  accountId: string,
  formFields: ReadonlyArray<{ field_key: string; field_type: string; options: unknown }>,
  rules: FormRules,
): Promise<FormLookups> {
  const wanted = new Set<string>()
  for (const [key, rule] of Object.entries(rules)) {
    if (rule.filter) wanted.add(key)
    if (rule.fill) wanted.add(rule.fill.from_field)
  }
  const lookups: FormLookups = {}
  const tables = new Map<string, { allowed: Set<string>; rows: Array<Record<string, unknown>> } | null>()

  for (const key of wanted) {
    const field = formFields.find((f) => f.field_key === key)
    if (!field || (field.field_type !== 'select' && field.field_type !== 'radio')) continue
    const cfg = getFieldConfig(field.options as FieldConfig | null)
    if (!cfg.source_table_id || !cfg.source_field_key) continue

    if (!tables.has(cfg.source_table_id)) {
      const source = await prisma.dataTable.findFirst({
        where: { id: cfg.source_table_id, account_id: accountId },
        select: { id: true, fields: { select: { field_key: true, label: true, field_type: true } } },
      })
      if (!source) {
        tables.set(cfg.source_table_id, null)
      } else {
        let rows = await prisma.dataRecord.findMany({
          where: { table_id: source.id, account_id: accountId },
          orderBy: { created_at: 'asc' },
          take: 1000,
          select: { data: true },
        })
        // A big table: its open rows are the newest, so read those too
        // (security re-review 2026-12-21).
        if (rows.length >= 1000) {
          const newest = await prisma.dataRecord.findMany({
            where: { table_id: source.id, account_id: accountId },
            orderBy: { created_at: 'desc' },
            take: 1000,
            select: { data: true },
          })
          rows = [...rows, ...newest.reverse()]
        }
        // Rows that have ended are not offered by a filtered dropdown or
        // used to fill a locked answer (one rule: schedule-dates.ts).
        const dateKeys = scheduleDateKeys(source.fields)
        const tz = dateKeys.length ? await businessTimezone(accountId) : null
        const today = tz ? todayIn(tz) : null
        tables.set(cfg.source_table_id, {
          allowed: new Set(source.fields.filter(lookupColumnAllowed).map((f) => f.field_key)),
          rows: rows
            .map((r) => (r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : {}))
            .filter((data) => !(today && tz && rowEnded(data, dateKeys, today, tz))),
        })
      }
    }
    const table = tables.get(cfg.source_table_id)
    if (!table || !table.allowed.has(cfg.source_field_key)) continue
    const cols = columnsNeeded(key, rules, cfg.source_field_key).filter((c) => table.allowed.has(c))
    lookups[key] = {
      option: cfg.source_field_key,
      rows: table.rows
        .map((data) => Object.fromEntries(cols.map((c) => [c, cellText(data[c])])))
        .filter((row) => row[cfg.source_field_key!]),
    }
  }
  return lookups
}

/** A form by its link, or null. Everything a stranger's request is
 *  allowed to reach starts here, and nothing outside the table's own
 *  account is ever read. */
export async function loadPublicForm(token: string): Promise<PublicForm | null> {
  if (!FORM_TOKEN.test(token)) return null
  const table = await findFormTable(token)
  return table ? buildPublicForm(table, token) : null
}

/** The same form as a stranger would get it, for the account's own
 *  settings screen — also while the form is off. */
export async function loadFormForSettings(accountId: string, tableId: string): Promise<PublicForm | null> {
  const table = await prisma.dataTable.findFirst({ where: { id: tableId, account_id: accountId }, select: FORM_TABLE_SELECT })
  return table ? buildPublicForm(table, table.form_token) : null
}

/** Everything of the business's own a reader sees, for translating. */
export function publicFormSources(form: PublicForm): CopySource[] {
  const values: Record<string, string[]> = {}
  for (const f of form.fields) {
    const own = form.lookups[f.key]
    const fill = form.config.rules[f.key]?.fill
    const from = fill ? form.lookups[fill.from_field] : undefined
    const list = [
      ...(own && form.config.rules[f.key]?.filter ? own.rows.map((r) => r[own.option] ?? '') : []),
      ...(fill && from ? from.rows.map((r) => r[fill.column] ?? '') : []),
    ].map((v) => v.trim()).filter(Boolean)
    if (list.length) values[f.key] = Array.from(new Set(list))
  }
  return copySources({
    title: form.config.title || form.tableName,
    intro: form.config.intro,
    success: form.config.success_message,
    consent: form.config.consent_text,
    groupLabel: groupActive(form.config.group) ? form.config.group.label : null,
    confirmTitle: form.config.confirm_page.enabled ? form.config.confirm_page.title : null,
    fields: form.fields.filter((f) => f.type !== 'html_block'),
    values,
  })
}

const FORM_TABLE_SELECT = {
  id: true,
  account_id: true,
  name: true,
  form_config: true,
  form_token: true,
  fields: {
    orderBy: [{ sort_order: 'asc' as const }, { created_at: 'asc' as const }],
    select: { field_key: true, label: true, field_type: true, required: true, options: true },
  },
}

type FormTable = NonNullable<Awaited<ReturnType<typeof findFormTable>>>
function findFormTable(token: string) {
  return prisma.dataTable.findUnique({ where: { form_token: token }, select: FORM_TABLE_SELECT })
}

async function buildPublicForm(table: FormTable, token: string | null): Promise<PublicForm> {
  const config = parseFormConfig(table.form_config, table.fields.map((f) => f.field_key))
  const shown = formFieldOrder(table.fields, config)
  // The links the names imply (month → programme → dates), on top of
  // any set by hand — unless the account switched them off. From here on
  // these are the rules: the page shows them and the submit enforces them.
  if (config.auto_link) {
    const sources = await describeSources(table.account_id, shown)
    const questions = shown
      .filter((f) => !WEB_FORM_DISPLAY_TYPES.has(f.field_type))
      .map((f) => ({ key: f.field_key, label: f.label }))
    config.rules = effectiveRules(config.rules, questions, sources, true).rules
  }
  const resolved = await resolveFormFields(table.account_id, shown)
  const fields: PublicFormField[] = resolved.map((f, i) => {
    const extra = getFieldConfig(shown[i].options as FieldConfig | null)
    const v = extra.validation ?? {}
    const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)
    const words = (s: unknown, max: number) =>
      typeof s === 'string' && s.trim() ? s.trim().slice(0, max) : undefined
    const out: PublicFormField = {
      ...f,
      placeholder: words(extra.placeholder, 120),
      // A section's own description is its help text.
      help: words(f.type === 'section_header' ? extra.content : extra.help_text, 600),
      min: num(v.min),
      max: num(v.max),
      minLength: num(v.minLength),
      maxLength: num(v.maxLength),
    }
    // A section heading is never required, whatever the column says.
    if (f.type === 'section_header') out.required = false
    // A dropdown whose options come from an empty table would refuse
    // every answer; the form offers a text box instead, which is the
    // honest fallback until the list exists.
    //
    // Not when every option has ended, though: a text box would then
    // accept anything (security review 2026-12-21). The dropdown stays,
    // empty, and says why.
    if (f.none_open) {
      out.help = 'Nothing is open right now. New dates are not announced yet.'
    } else if ((f.type === 'select' || f.type === 'radio') && !f.options?.length) {
      out.type = 'text'
    }
    const display = config.choice_display[f.key]
    if (display && (out.type === 'select' || out.type === 'radio')) out.display = display
    if (config.labels[f.key]) {
      out.columnLabel = f.label
      out.label = config.labels[f.key]
    }
    return out
  })

  const [company, account, responses, lookups] = await Promise.all([
    prisma.companyProfile
      .findUnique({
        where: { account_id: table.account_id },
        select: { display_name: true, legal_name: true, phone: true, email: true, website: true, address: true, city: true },
      })
      .catch(() => null),
    prisma.account.findUnique({ where: { id: table.account_id }, select: { name: true } }).catch(() => null),
    prisma.dataRecord.count({ where: { table_id: table.id, account_id: table.account_id, source: 'web_form' } }),
    buildLookups(table.account_id, shown, config.rules),
  ])

  const businessName =
    config.brand.name || company?.display_name?.trim() || company?.legal_name?.trim() || account?.name?.trim() || null
  const website = company?.website?.trim()
  const contact = config.brand.show_contact && company
    ? {
        phone: company.phone?.trim() || null,
        email: company.email?.trim() || null,
        // Only a web address becomes a link on the page.
        website: website && /^https?:\/\//i.test(website) ? website : website ? `https://${website}` : null,
        address: [company.address?.trim(), company.city?.trim()].filter(Boolean).join(', ') || null,
      }
    : null

  return {
    tableId: table.id,
    accountId: table.account_id,
    tableName: table.name,
    businessName,
    brand: {
      name: businessName,
      tagline: config.brand.tagline,
      color: BRAND_COLORS[config.brand.color].hex,
      logoUrl: config.brand.logo_file_id && token ? `/api/forms/${token}/logo` : null,
      contact: contact && Object.values(contact).some(Boolean) ? contact : null,
    },
    config,
    fields,
    lookups,
    responses,
  }
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

export type FormValidation =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; problems: string[] }

type Scalar = string | number | boolean | null | undefined

function isScalar(v: unknown): v is Scalar {
  return v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

/**
 * The limits a table sets on a field, applied to what the assistant's
 * validator has already accepted. A field's own regex pattern is
 * deliberately not run here: it is written by an admin and would be
 * evaluated against a stranger's input, and a badly written pattern is
 * enough to stall the server on a crafted answer.
 */
function limitProblem(field: PublicFormField, value: unknown): string | null {
  if (typeof value === 'number') {
    if (field.min !== undefined && value < field.min) return `"${field.label}" must be at least ${field.min}.`
    if (field.max !== undefined && value > field.max) return `"${field.label}" must be at most ${field.max}.`
    return null
  }
  if (typeof value === 'string') {
    const length = [...value].length
    if (field.minLength !== undefined && length < field.minLength) {
      return `"${field.label}" needs at least ${field.minLength} characters.`
    }
    if (field.maxLength !== undefined && length > field.maxLength) {
      return `"${field.label}" can be at most ${field.maxLength} characters.`
    }
  }
  return null
}

/**
 * Every declared field, checked; anything undeclared, refused. The
 * types the assistant also writes go through the assistant's own
 * validator, so a row typed on the web and a row taken on WhatsApp are
 * held to the same rules.
 */
export function validateFormValues(
  fields: PublicFormField[],
  raw: unknown,
  logic: { rules: FormRules; lookups: FormLookups } = { rules: {}, lookups: {} },
): FormValidation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['Nothing was sent.'] }
  const sent = raw as Record<string, unknown>

  // The rules, applied here and never trusted from the page: a hidden
  // question is dropped, a locked one is recomputed from the table, and
  // a filtered dropdown accepts only what the earlier answer allows.
  const answers: Answers = {}
  for (const [k, v] of Object.entries(sent)) {
    if (typeof v === 'string' || typeof v === 'boolean') answers[k] = v
    else if (typeof v === 'number') answers[k] = String(v)
  }
  const input: Record<string, unknown> = { ...sent }
  const skip = new Set<string>()
  const narrowed = new Map<string, string[]>()
  for (const f of fields) {
    const rule = logic.rules[f.key]
    if (!rule) continue
    if (!isShown(f.key, logic.rules, answers)) {
      skip.add(f.key)
      delete input[f.key]
      continue
    }
    if (rule.fill?.locked) {
      const v = fillValue(f.key, logic.rules, logic.lookups, answers)
      if (v) input[f.key] = v
      else delete input[f.key]
    }
    const allowed = optionsFor(f.key, logic.rules, logic.lookups, answers)
    if (allowed && answers[rule.filter?.depends_on ?? '']) narrowed.set(f.key, allowed)
  }
  fields = fields
    .filter((f) => !skip.has(f.key))
    .map((f) => (narrowed.has(f.key) ? { ...f, options: narrowed.get(f.key)! } : f))
  const problems: string[] = []
  const values: Record<string, unknown> = {}
  const delegated: RegistrationField[] = []
  const delegatedRaw: Record<string, unknown> = {}

  const answerable = fields.filter((f) => !WEB_FORM_DISPLAY_TYPES.has(f.type))
  const known = new Set([...answerable.map((f) => f.key), ...skip])
  if (Object.keys(input).some((key) => !known.has(key))) {
    problems.push('The form sent a field it does not have. Reload the page and try again.')
  }

  for (const field of answerable) {
    const v = input[field.key]
    if (!isScalar(v)) {
      problems.push(`"${field.label}" could not be read.`)
      continue
    }
    if (field.type === 'boolean') {
      const on = v === true || v === 'true' || v === 'on' || v === 'yes'
      if (field.required && !on) problems.push(`Please tick "${field.label}".`)
      values[field.key] = on
      continue
    }
    const textValue = v === undefined || v === null ? '' : String(v).trim()
    if (!textValue) {
      if (field.required) problems.push(`"${field.label}" is required.`)
      continue
    }
    if (field.type === 'time') {
      if (TIME.test(textValue)) values[field.key] = textValue
      else problems.push(`"${field.label}" has to be a time like 09:30.`)
      continue
    }
    if (field.type === 'textarea') {
      values[field.key] = textValue.slice(0, 5_000)
      continue
    }
    const { key, label, type, required, options, none_open } = field
    delegated.push({
      key, label, type: type === 'radio' ? 'select' : type, required,
      ...(options ? { options } : {}),
      ...(none_open ? { none_open: true } : {}),
    })
    delegatedRaw[key] = textValue
  }

  const checked = validateValues(delegated, delegatedRaw, { requireAll: false })
  if (checked.ok) Object.assign(values, checked.values)
  else problems.push(...checked.problems)

  for (const field of answerable) {
    const problem = field.key in values ? limitProblem(field, values[field.key]) : null
    if (problem) problems.push(problem)
  }

  return problems.length ? { ok: false, problems: Array.from(new Set(problems)) } : { ok: true, values }
}

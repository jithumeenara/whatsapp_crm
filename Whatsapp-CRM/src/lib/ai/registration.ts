/**
 * Letting the assistant take a registration, for any business.
 *
 * Nothing here knows what is being registered for. An account defines a
 * Data Store table — programme registrations, service bookings, job
 * applications, whatever their business actually takes — marks the fields
 * that are required, and ticks a box to say the assistant may write into
 * it. The assistant reads that definition. There is no shape of form
 * written into this code.
 *
 * The flow it supports is deliberately two-stage: ask for the required
 * fields, save, *then* offer the rest. A customer who has answered four
 * questions and been told they are registered will often answer four
 * more; a customer facing twelve questions before anything is saved
 * frequently answers none, and there is no record they were ever
 * interested.
 *
 * ── Why the validation below is so unforgiving ──────────────────────
 *
 * This is the one place in the app where a language model writes to the
 * database. Everything a model produces is a suggestion, including the
 * field names — it will occasionally invent a key, answer a dropdown with
 * a word that isn't one of the options, or put a sentence where a number
 * belongs. So nothing is trusted: unknown keys are refused rather than
 * stored, every value is checked against its declared type, and a `select`
 * must match an option exactly. A rejection comes back as a readable
 * sentence, which the model can act on by asking the customer again.
 */

import { prisma } from '@/lib/db'
import { businessTimezone } from './human-date'
// Shared with the table's settings panel, which counts what the assistant
// will ask for. Kept in one place so the count shown to the account and
// the questions actually asked can never disagree.
import {
  AI_FILLABLE_FIELD_TYPES,
  getFieldConfig,
  getSelectItems,
  type FieldConfig,
  type SelectOption,
} from '@/lib/data-store/types'

export interface RegistrationField {
  key: string
  label: string
  type: string
  required: boolean
  /** For `select`: the only values that will be accepted. */
  options?: string[]
  /** Options come from a schedule whose every entry has already ended:
   *  nothing can be registered for until new dates are added. */
  none_open?: boolean
}

export interface RegistrationForm {
  table_id: string
  name: string
  slug: string
  description: string | null
  required_fields: RegistrationField[]
  optional_fields: RegistrationField[]
  /** Field keys that, with the customer, identify a duplicate. Empty
   *  means the same person may register as often as they like. */
  unique_by: string[]
  /** Fields that "full" is counted over, and the ceiling. Counted
   *  across every customer, unlike unique_by: a seat taken by somebody
   *  else is still taken. Null limit means no ceiling. */
  capacity_by: string[]
  capacity_limit: number | null
}

/** A field, plus where its options come from if they are not written
 *  out by hand. The source is resolved by the caller, which can batch
 *  the reads instead of doing one per field. */
type FieldWithSource = RegistrationField & {
  _source?: { tableId: string; fieldKey: string }
}

/**
 * One field, with the values it will actually accept.
 *
 * ── Why the options matter more than they look ──────────────────────
 *
 * This read only the legacy array shape, so a `select` field saved any
 * time in the last year — which stores a FieldConfig object — came back
 * with no options at all. `validateValues` then had nothing to check
 * against, and the assistant could write whatever it liked into a
 * dropdown.
 *
 * What that costs showed up in a live test. The Training table holds one
 * scheduled programme; the knowledge documents list every *type* of
 * programme the institute runs. Asked to register, the assistant offered
 * a Ministerial Staff batch that exists in a brochure and not in the
 * schedule, and started collecting details for it. The office would have
 * received a registration for a batch that was never running.
 *
 * A field whose options come from another table fixes that at the root,
 * and does it for any business: a clinic's Doctor field reads the
 * Doctors table, a shop's Product field reads the catalogue, this
 * institute's Programme field reads the programmes actually scheduled.
 * What the assistant may write is then whatever is really there,
 * enforced in code rather than hoped for in a prompt.
 */
function toField(f: {
  field_key: string
  label: string
  field_type: string
  required: boolean
  options: unknown
}): FieldWithSource {
  const stored = f.options as FieldConfig | SelectOption[] | null

  // Hand-written options, in either the legacy array shape or the
  // current FieldConfig one. getSelectItems handles both.
  const options = getSelectItems(stored)
    .map((o) => (typeof o === 'string' ? o : String(o?.label ?? o?.value ?? '')))
    .filter(Boolean)

  const base: RegistrationField = {
    key: f.field_key,
    label: f.label,
    type: f.field_type,
    required: f.required,
    ...(options.length ? { options } : {}),
  }

  if (options.length) return base

  const config = getFieldConfig(stored)
  if (config.source_table_id && config.source_field_key) {
    return {
      ...base,
      _source: { tableId: config.source_table_id, fieldKey: config.source_field_key },
    }
  }

  return base
}

/**
 * Date columns that are a person's or a record's own date, not when
 * something runs. "Date of birth" or "Joined on" in a Doctors table must
 * never hide a doctor; "Date from" / "Date To" / "Start" in a schedule do
 * decide whether a batch is still on offer.
 */
const NOT_A_SCHEDULE = /birth|dob|born|join|hire|creat|added|updat|modif|regist|sign.?up|since|issued|purchas|bought|manufactur|mfg|paid|payment|received/i

/** The schedule date columns of a table (see NOT_A_SCHEDULE). */
async function scheduleDateKeys(accountId: string, tableId: string): Promise<string[]> {
  const fields = await prisma.dataField.findMany({
    where: { table_id: tableId, account_id: accountId, field_type: { in: ['date', 'datetime'] } },
    select: { field_key: true, label: true },
  })
  return fields.filter((f) => !NOT_A_SCHEDULE.test(`${f.label} ${f.field_key}`)).map((f) => f.field_key)
}

/** yyyy-mm-dd from the usual spellings (ISO, dd/mm/yyyy, dd-mm-yyyy,
 *  dd.mm.yyyy); null for anything else, which then decides nothing. */
function ymdOf(value: unknown): string | null {
  const text = value === undefined || value === null ? '' : String(value).trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return null
}

/** Today's date where the business is (AGENTS.md rule 10), as yyyy-mm-dd. */
function todayIn(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

/**
 * The distinct values a column holds right now, leaving out rows that
 * have already ended.
 *
 * Owner, 2026-12-21: on 21 December the assistant offered to register a
 * customer for a programme that ran 14–18 December. The Training table
 * still held that row, so it was still "on offer" and would have been
 * accepted. A row is left out when it has schedule dates and every one of
 * them is before today in the business's own zone; a row with no dates is
 * kept. `allEnded` says the table had rows but all of them have ended, so
 * the field can say "nothing is open" instead of accepting anything.
 */
async function readColumnValues(
  accountId: string,
  tableId: string,
  fieldKey: string,
): Promise<{ values: string[]; allEnded: boolean }> {
  const rows = await prisma.dataRecord.findMany({
    where: { table_id: tableId, account_id: accountId },
    select: { data: true },
    take: 500,
  })
  // A failed look-up only means no row is left out — the same as before.
  const dateKeys = await scheduleDateKeys(accountId, tableId).catch((err) => {
    console.error('[registration] schedule date columns unreadable:', err)
    return [] as string[]
  })
  const today = dateKeys.length ? todayIn(await businessTimezone(accountId)) : null
  const seen = new Set<string>()
  let sawEnded = false
  for (const row of rows) {
    const data = (row.data as Record<string, unknown>) ?? {}
    const value = data[fieldKey]
    const text = value === undefined || value === null ? '' : String(value).trim()
    if (!text) continue
    if (today) {
      const dates = dateKeys.map((k) => ymdOf(data[k])).filter((d): d is string => d !== null)
      if (dates.length > 0 && dates.every((d) => d < today)) {
        sawEnded = true
        continue
      }
    }
    seen.add(text)
  }
  return { values: [...seen], allEnded: sawEnded && seen.size === 0 }
}

/**
 * How long a form definition is reused before being re-read.
 *
 * Matches the flow engine's policy cache. Two queries per inbound
 * message is not much on its own, but it sits directly between a
 * customer's message and their reply, and a form definition changes when
 * somebody edits a table — minutes apart at most, never mid-conversation.
 * A minute of staleness costs nothing; the round trip is paid on every
 * single message.
 */
const FORM_CACHE_MS = 60_000
const formCache = new Map<string, { at: number; forms: RegistrationForm[] }>()

/** Drops an account's cached forms, so a table edit shows up at once
 *  rather than up to a minute later. */
export function invalidateRegistrationForms(accountId: string): void {
  formCache.delete(accountId)
}

/** Every table this account has opened to the assistant. */
export async function listRegistrationForms(accountId: string): Promise<RegistrationForm[]> {
  const cached = formCache.get(accountId)
  if (cached && Date.now() - cached.at < FORM_CACHE_MS) return cached.forms

  const tables = await prisma.dataTable.findMany({
    where: { account_id: accountId, ai_can_register: true },
    orderBy: { sort_order: 'asc' },
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      ai_unique_by: true,
      ai_capacity_by: true,
      ai_capacity_limit: true,
      fields: {
        orderBy: { sort_order: 'asc' },
        select: {
          field_key: true,
          label: true,
          field_type: true,
          required: true,
          options: true,
        },
      },
    },
  })

  // Every distinct table/column a field draws its options from, read
  // once each rather than once per field.
  const sourced = new Map<string, { values: string[]; allEnded: boolean }>()
  for (const t of tables) {
    for (const f of t.fields) {
      if (!AI_FILLABLE_FIELD_TYPES.has(f.field_type)) continue
      const source = toField(f)._source
      if (!source) continue
      const key = `${source.tableId}:${source.fieldKey}`
      if (!sourced.has(key)) {
        sourced.set(
          key,
          await readColumnValues(accountId, source.tableId, source.fieldKey).catch(() => ({ values: [], allEnded: false })),
        )
      }
    }
  }

  const forms = tables.map((t) => {
    const fillable = t.fields
      .filter((f) => AI_FILLABLE_FIELD_TYPES.has(f.field_type))
      .map((f): RegistrationField => {
        const { _source, ...field } = toField(f)
        if (!_source) return field
        const live = sourced.get(`${_source.tableId}:${_source.fieldKey}`)
        // Every scheduled one has ended: nothing is open, said plainly.
        if (live?.allEnded) return { ...field, options: [], none_open: true }
        // An empty source leaves the field without options rather than
        // with an empty list: an empty list refuses every answer, and a
        // table nobody has filled in yet is a configuration problem, not
        // a reason to make registration impossible.
        return live?.values.length ? { ...field, options: live.values } : field
      })
    return {
      table_id: t.id,
      name: t.name,
      slug: t.slug,
      description: t.description,
      required_fields: fillable.filter((f) => f.required),
      optional_fields: fillable.filter((f) => !f.required),
      // Only keys that still exist as fillable fields. A rule naming a
      // field somebody has since deleted would otherwise match every
      // row on "undefined equals undefined" and refuse everything.
      unique_by: keysThatExist(t.ai_unique_by, fillable),
      capacity_by: keysThatExist(t.ai_capacity_by, fillable),
      capacity_limit:
        typeof t.ai_capacity_limit === 'number' && t.ai_capacity_limit > 0
          ? t.ai_capacity_limit
          : null,
    }
  })

  formCache.set(accountId, { at: Date.now(), forms })
  return forms
}

/**
 * A table's fields with the values each will accept — the same reading
 * the assistant gets, for the public web form. Options drawn from another
 * table are the values really there now, so a web form cannot be used
 * to register for a batch that is not running either.
 */
export async function resolveFormFields(
  accountId: string,
  fields: ReadonlyArray<{ field_key: string; label: string; field_type: string; required: boolean; options: unknown }>,
): Promise<RegistrationField[]> {
  const sourced = new Map<string, { values: string[]; allEnded: boolean }>()
  const out: RegistrationField[] = []
  for (const f of fields) {
    const { _source, ...field } = toField(f)
    if (!_source) {
      out.push(field)
      continue
    }
    const key = `${_source.tableId}:${_source.fieldKey}`
    if (!sourced.has(key)) {
      sourced.set(key, await readColumnValues(accountId, _source.tableId, _source.fieldKey).catch(() => ({ values: [], allEnded: false })))
    }
    const live = sourced.get(key)
    if (live?.allEnded) out.push({ ...field, options: [], none_open: true })
    else out.push(live?.values.length ? { ...field, options: live.values } : field)
  }
  return out
}

/**
 * Keeps only the field keys the table still has.
 *
 * A rule naming a field somebody has since deleted would otherwise match
 * every row on "undefined equals undefined" — refusing every
 * registration, or declaring the table full, with nothing on screen
 * explaining why.
 */
function keysThatExist(raw: unknown, fillable: RegistrationField[]): string[] {
  return (Array.isArray(raw) ? (raw as unknown[]) : [])
    .filter((k): k is string => typeof k === 'string')
    .filter((k) => fillable.some((f) => f.key === k))
}

export type ValidationResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; problems: string[] }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
/** Deliberately loose: people write numbers with spaces, dashes and a
 *  country code or not, and refusing a real number because of a hyphen
 *  is a worse failure than storing one. */
const PHONE = /^[+]?[\d\s\-()]{7,20}$/

/**
 * Check what the model produced against what the table actually declares.
 *
 * Returns readable problems rather than codes, because they go straight
 * back to the model as a tool result and become the next question it asks
 * the customer.
 */
export function validateValues(
  fields: RegistrationField[],
  raw: Record<string, unknown>,
  { requireAll }: { requireAll: boolean },
): ValidationResult {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const problems: string[] = []
  const values: Record<string, unknown> = {}

  // Anything not declared on this table is refused outright. A model that
  // invents "student_name" when the field is "name" must be told, not
  // quietly obeyed — a stored key nothing reads is a record that looks
  // complete and is not.
  for (const key of Object.keys(raw)) {
    if (!byKey.has(key)) {
      problems.push(`There is no field called "${key}" on this form.`)
    }
  }

  for (const field of fields) {
    const supplied = raw[field.key]
    const isEmpty =
      supplied === undefined || supplied === null || String(supplied).trim() === ''

    if (isEmpty) {
      if (requireAll && field.required) {
        problems.push(`"${field.label}" is required.`)
      }
      continue
    }

    const text = String(supplied).trim()

    if (field.none_open) {
      problems.push(
        `Nothing is open for "${field.label}" right now: every one listed has already ended, and new dates are not announced yet.`,
      )
      continue
    }

    switch (field.type) {
      case 'number': {
        const n = Number(text.replace(/,/g, ''))
        if (!Number.isFinite(n)) {
          problems.push(`"${field.label}" has to be a number — got "${text}".`)
          continue
        }
        values[field.key] = n
        break
      }
      case 'date': {
        const d = new Date(text)
        if (Number.isNaN(d.getTime())) {
          problems.push(`"${field.label}" has to be a date — got "${text}".`)
          continue
        }
        // Stored as a plain date string, matching what the Data Store UI
        // writes, so a record created here looks like one typed by hand.
        values[field.key] = d.toISOString().slice(0, 10)
        break
      }
      case 'email': {
        if (!EMAIL.test(text)) {
          problems.push(`"${field.label}" does not look like an email address.`)
          continue
        }
        values[field.key] = text
        break
      }
      case 'phone': {
        if (!PHONE.test(text)) {
          problems.push(`"${field.label}" does not look like a phone number.`)
          continue
        }
        values[field.key] = text
        break
      }
      case 'url': {
        try {
          const u = new URL(text)
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme')
          values[field.key] = u.toString()
        } catch {
          problems.push(`"${field.label}" has to be a web address starting http:// or https://.`)
        }
        break
      }
      case 'select': {
        const allowed = field.options ?? []
        // Matched case-insensitively, then stored in the table's own
        // spelling: a customer saying "sub staff" should not create a
        // value that no filter or report will ever match.
        const hit = allowed.find((o) => o.toLowerCase() === text.toLowerCase())
        if (!hit) {
          problems.push(
            `"${field.label}" has to be one of: ${allowed.join(', ')} — got "${text}".`,
          )
          continue
        }
        values[field.key] = hit
        break
      }
      default: {
        // Plain text. Capped so one runaway generation cannot write a
        // novel into a cell.
        values[field.key] = text.slice(0, 2_000)
      }
    }
  }

  return problems.length ? { ok: false, problems } : { ok: true, values }
}

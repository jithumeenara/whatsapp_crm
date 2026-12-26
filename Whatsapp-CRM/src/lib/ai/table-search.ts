/**
 * Searching the business's own tables for the customer-facing assistant.
 *
 * ── Why a search, not knowledge ─────────────────────────────────────
 *
 * A table given to the model as text is only as good as the model's
 * reading of it: it picks rows by eye, compares dates and fees in its
 * head, and can only see the rows that fitted in the prompt. Research on
 * tables says the same thing our own transcripts did — lists came back
 * incomplete, "October" picked up a September row, a fee was retyped
 * wrong. So the model now says *what* it wants (a table, a month, a date,
 * a limit) and this code does the finding: exact comparisons, every row,
 * the live table rather than a snapshot.
 *
 * ── What it can reach ───────────────────────────────────────────────
 *
 * Only tables connected as customer knowledge that are not people's own
 * submissions (see knowledge-store.ts / people-tables.ts), only columns
 * that knowledge would show, read-only, a bounded number of rows. The
 * model names a table and conditions; it never writes a query.
 *
 * This file is the pure part — matching, rendering, the placeholder — so
 * it can be tested without a database. table-search-store.ts loads.
 */

import { scheduleDateKeys } from '@/lib/data-store/schedule-dates'
import { englishFor, monthOf, normalizeMalayalam, MONTH_ENGLISH } from './term-bridge'

export interface SearchField {
  key: string
  label: string
  type: string
}

export interface LoadedTable {
  tableId: string
  knowledgeId: string
  name: string
  purpose: string | null
  fields: SearchField[]
  rows: Array<{ id: string; data: Record<string, unknown> }>
  /** Column the customer must choose before rows are listed. */
  askFirst: string | null
  /** Date column that decides what counts as upcoming. */
  upcomingBy: string | null
  /** More rows exist than were read. */
  truncated: boolean
}

export const MATCHES = [
  'is', 'contains', 'in_month', 'before', 'after', 'from', 'until',
  'less_than', 'more_than', 'at_most', 'at_least', 'has_value',
] as const
export type Match = (typeof MATCHES)[number]

/** A placeholder that says "nothing here": N/A, NA, -, nil, not available.
 *  Left out of what the customer sees. "None" is not here — "Fee: None"
 *  means something. */
export function isBlankish(text: string): boolean {
  return /^(n\/?a|-+|–|—|nil|null|not available|not applicable)$/i.test(text.trim())
}

/** For "available on …": also not an entry when the cell says the
 *  person or place is off that day. */
function isNotAvailable(text: string): boolean {
  return (
    isBlankish(text) ||
    /^(none|no|x|✗|✕|off|day off|leave|on leave|holiday|closed|not working|unavailable)$/i.test(text.trim())
  )
}

/** A running-number column (S. No, Sl No, #) means nothing to a customer. */
function isSerialColumn(label: string): boolean {
  return /^(s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|serial( no\.?| number)?|#|no\.?)$/i.test(label.trim())
}

/** More than this many details and a row is shown one detail per line — a
 *  phone screen cannot read a run-on line of "Label: value · Label: value". */
const ONE_LINE_MAX_PARTS = 3

export interface SearchFilter {
  column: string
  match: string
  value: string
}

export interface SearchArgs {
  table?: unknown
  /** Old shape, a list of {column, match, value}: still read (saved evals, sheets). */
  filters?: unknown
  /** Flat conditions, what the model is offered (a list of objects made Gemini write the call as text). */
  filter1_column?: unknown
  filter1_match?: unknown
  filter1_value?: unknown
  filter2_column?: unknown
  filter2_match?: unknown
  filter2_value?: unknown
  filter3_column?: unknown
  filter3_match?: unknown
  filter3_value?: unknown
  words?: unknown
  upcoming_only?: unknown
  limit?: unknown
  /** true: every column of each row (the customer asked for one item's details). */
  details?: unknown
}

export interface FoundRecord {
  /** The line the customer is shown, exactly. */
  line: string
  /** The same row's raw values, for checking a retyped line against. */
  raw: string
}

export type SearchOutcome =
  | {
      kind: 'records'
      table: string
      matched: number
      shown: number
      records: FoundRecord[]
      list: string
      how_to_show: string
      note?: string
      available?: Record<string, string[]>
    }
  | { kind: 'needs'; table: string; needs: string; choices: string[]; note: string }
  | { kind: 'error'; error: string }

export const RECORDS_PLACEHOLDER = '[[records]]'
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 25
/** A column with at most this many different values is offered as
 *  choices ("Month: september, october"). */
const MAX_CHOICES = 30

// ── Normalising ─────────────────────────────────────────────────────

export function norm(value: unknown): string {
  return normalizeMalayalam(String(value ?? ''))
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .replace(/^[\s.,;:!?'"()[\]-]+|[\s.,;:!?'"()[\]-]+$/g, '')
    .trim()
}

/** Column names compared loosely: "Date To", "date_to", "dateto". */
function key(value: string): string {
  return norm(value).replace(/[^\p{L}\p{N}]+/gu, '')
}

function cellText(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (Array.isArray(raw)) return raw.map(cellText).filter(Boolean).join(', ')
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>
    for (const k of ['label', 'name', 'title', 'value']) if (typeof o[k] === 'string') return String(o[k]).trim()
    return ''
  }
  return String(raw).trim()
}

// ── Dates ───────────────────────────────────────────────────────────

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A cell or a value as YYYY-MM-DD, or null. Day-first for slashes —
 *  12/10/2026 is the 12th of October here. */
export function asDate(raw: unknown): string | null {
  const s = cellText(raw)
  if (!s) return null
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (m) return ymd(+m[1], +m[2], +m[3])
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)
  if (m) return ymd(+m[3], +m[2], +m[1])
  m = /^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(s)
  if (m) {
    const month = monthOf(m[2])
    if (month) return ymd(+m[3], month, +m[1])
  }
  // Not bare digit runs: a ten-digit cell is far more often a phone
  // number than a timestamp.
  return null
}

function ymd(y: number, m: number, d: number): string | null {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y > 1900)) return null
  const date = new Date(Date.UTC(y, m - 1, d))
  if (date.getUTCMonth() !== m - 1) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** A date the model or customer named — "today", "tomorrow", an ISO or
 *  day-first date — worked out from today in the business's zone. */
export function resolveDate(value: string, today: string): string | null {
  const v = norm(value)
  if (v === 'today' || v === 'ഇന്ന്') return today
  if (v === 'tomorrow' || v === 'നാളെ') return addDays(today, 1)
  if (v === 'yesterday' || v === 'ഇന്നലെ') return addDays(today, -1)
  return asDate(value.trim())
}

/** A month the model or customer named: "October", "ഒക്ടോബർ", "2026-10",
 *  "this_month", "next_month". A month without a year is its next
 *  occurrence counting this one — asked in September, "October" is this
 *  year's; asked in November, next year's. */
export function resolveMonth(value: string, today: string): { year: number; month: number; yearGiven: boolean } | null {
  const v = norm(value).replace(/\s+/g, '_')
  const [ty, tm] = today.split('-').map(Number)
  if (v === 'this_month' || v === 'ഈ_മാസം') return { year: ty, month: tm, yearGiven: true }
  if (v === 'next_month' || v === 'അടുത്ത_മാസം') return tm === 12 ? { year: ty + 1, month: 1, yearGiven: true } : { year: ty, month: tm + 1, yearGiven: true }
  let m = /^(\d{4})-(\d{1,2})$/.exec(v)
  if (m && +m[2] >= 1 && +m[2] <= 12) return { year: +m[1], month: +m[2], yearGiven: true }
  m = /^([^\d_]+)_?(\d{4})$/.exec(v)
  if (m) {
    const month = monthOf(m[1])
    if (month) return { year: +m[2], month, yearGiven: true }
  }
  const month = monthOf(v.split('_')[0])
  if (!month) return null
  return { year: month >= tm ? ty : ty + 1, month, yearGiven: false }
}

function prettyDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${MONTH_SHORT[m - 1]} ${y}`
}

// ── Numbers ─────────────────────────────────────────────────────────

function asNumber(raw: unknown): number | null {
  const s = cellText(raw).replace(/[,\s₹$€£]|rs\.?|inr/gi, '')
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null
  return Number(s)
}

// ── Column roles ────────────────────────────────────────────────────

const isDateField = (f: SearchField) => f.type === 'date' || f.type === 'datetime'
const START_LABEL = /\b(from|start|begin|starts|commence)|തുടക്ക|മുതൽ/i
const END_LABEL = /\b(to|end|till|until|last|ends|close)\b|വരെ|അവസാന/i
const TITLE_LABEL = /name|title|programme|program|course|product|item|service|doctor|subject|event|plan|package/i

function dateFields(table: LoadedTable): SearchField[] {
  // A text column is a date column when its values are dates.
  return table.fields.filter(
    (f) =>
      isDateField(f) ||
      (f.type === 'text' &&
        table.rows.length > 0 &&
        table.rows.filter((r) => cellText(r.data[f.key])).every((r) => asDate(r.data[f.key]) !== null) &&
        table.rows.some((r) => asDate(r.data[f.key]) !== null)),
  )
}

function startAndEnd(table: LoadedTable): { start: SearchField | null; end: SearchField | null } {
  const dates = dateFields(table)
  if (dates.length === 0) return { start: null, end: null }
  const start = dates.find((f) => START_LABEL.test(f.label)) ?? dates[0]
  const end = dates.find((f) => f !== start && END_LABEL.test(f.label)) ?? null
  return { start, end }
}

function titleField(table: LoadedTable): SearchField | null {
  const texty = table.fields.filter((f) => f.type === 'text' || f.type === 'select')
  return texty.find((f) => TITLE_LABEL.test(f.label)) ?? texty[0] ?? null
}

export function findColumn(table: LoadedTable, name: string): SearchField | null {
  const k = key(name)
  if (!k) return null
  return (
    table.fields.find((f) => key(f.label) === k || key(f.key) === k) ??
    table.fields.find((f) => key(f.label).includes(k) || k.includes(key(f.label))) ??
    null
  )
}

export function findTable(tables: readonly LoadedTable[], name: string): LoadedTable | null {
  const k = key(name)
  if (!k) return tables.length === 1 ? tables[0] : null
  return tables.find((t) => key(t.name) === k) ?? tables.find((t) => key(t.name).includes(k) || k.includes(key(t.name))) ?? null
}

/** The different values a column holds, in first-seen order. */
export function choicesOf(rows: LoadedTable['rows'], field: SearchField): string[] {
  const seen = new Map<string, string>()
  for (const r of rows) {
    const t = cellText(r.data[field.key])
    if (t && !seen.has(norm(t))) seen.set(norm(t), t)
  }
  return [...seen.values()]
}

// ── Matching one condition ──────────────────────────────────────────

function wordsOf(text: string): string[] {
  return norm(text).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => Array.from(w).length > 1)
}

/**
 * `needle` appears in `h` starting at the beginning of a word. Not just
 * anywhere: "neurology" holds the letters "urology", and a customer asking
 * for the urologist got the neurologist first (Hospital, 2026-12-12).
 * A word's start still matches — "cardio" finds "Cardiology".
 */
function hasFromWordStart(h: string, needle: string): boolean {
  if (!needle) return false
  // A number is not a word: 9876543210 is inside +919876543210.
  if (/^\d{5,}$/.test(needle)) return h.includes(needle)
  for (let i = h.indexOf(needle); i !== -1; i = h.indexOf(needle, i + 1)) {
    if (i === 0 || !/[\p{L}\p{M}\p{N}]/u.test(h[i - 1])) return true
  }
  return false
}

export function textHas(haystack: string, needle: string): boolean {
  return matcherFor(needle)(norm(haystack))
}

/** textHas with the needle prepared once, for an already-normalised
 *  haystack: many rows checked against one value. */
function matcherFor(needle: string): (h: string) => boolean {
  const n = norm(needle)
  if (!n) return () => true
  // Every word of the value, in either script: "ഗോൾഡ് ലോൺ" finds "Gold loan".
  const words = wordsOf(n).map((w) => ({
    w,
    // "programmes" finds "Programme".
    stem: /^[a-z]{5,}$/.test(w) ? w.replace(/(es|s)$/, '') : null,
    english: englishFor(w),
  }))
  return (h) =>
    hasFromWordStart(h, n) ||
    (words.length > 0 &&
      words.every(
        ({ w, stem, english }) =>
          hasFromWordStart(h, w) || (stem !== null && hasFromWordStart(h, stem)) || english.some((e) => hasFromWordStart(h, e)),
      ))
}

function sameValue(cell: string, value: string): boolean {
  if (!cell) return false
  if (norm(cell) === norm(value)) return true
  const a = monthOf(cell)
  if (a !== null && a === monthOf(value)) return true
  const x = asNumber(cell)
  const y = asNumber(value)
  if (x !== null && y !== null) return x === y
  return false
}

function matchesFilter(
  row: LoadedTable['rows'][number],
  field: SearchField,
  match: Match,
  value: string,
  today: string,
  isDate: boolean,
): boolean {
  const raw = row.data[field.key]
  const cell = cellText(raw)

  switch (match) {
    case 'is': {
      if (isDate) {
        const want = resolveDate(value, today)
        if (want) return asDate(raw) === want
      }
      return cell.split(/\s*,\s*/).some((part) => sameValue(part, value)) || sameValue(cell, value)
    }
    case 'contains':
      return textHas(cell, value)
    case 'has_value':
      // "Who is available on Monday": a real entry, not empty or N/A.
      return cell !== '' && !isNotAvailable(cell)
    case 'in_month': {
      const want = resolveMonth(value, today)
      if (!want) return false
      const d = asDate(raw)
      if (d) {
        // A dated row: that month of that year (the next one, when no
        // year was named).
        const [y, m] = d.split('-').map(Number)
        return m === want.month && y === want.year
      }
      // A month written as a word in the cell: "october".
      return monthOf(cell) === want.month
    }
    case 'before':
    case 'after':
    case 'from':
    case 'until': {
      const want = resolveDate(value, today)
      const d = asDate(raw)
      if (!want || !d) return false
      if (match === 'before') return d < want
      if (match === 'after') return d > want
      if (match === 'from') return d >= want
      return d <= want
    }
    case 'less_than':
    case 'more_than':
    case 'at_most':
    case 'at_least': {
      const want = asNumber(value)
      const n = asNumber(raw)
      if (want === null || n === null) return false
      if (match === 'less_than') return n < want
      if (match === 'more_than') return n > want
      if (match === 'at_most') return n <= want
      return n >= want
    }
  }
}

// ── Rendering ───────────────────────────────────────────────────────

function formatCell(field: SearchField, raw: unknown, isDate: boolean): string {
  if (isDate) {
    const d = asDate(raw)
    if (d) return prettyDate(d)
  }
  if (field.type === 'number') {
    const n = asNumber(raw)
    if (n !== null) return n.toLocaleString('en-IN')
  }
  return cellText(raw).replace(/\*/g, '')
}

/** A short row for a list: the name, one main detail, and only the
 *  columns the customer asked about (e.g. that day's time). */
export interface ShortView {
  /** Columns the customer asked about, shown as "Label: value". */
  asked: ReadonlySet<string>
  /** Columns already known from the question (e.g. the speciality). */
  known: ReadonlySet<string>
}

/** The first plain, short text column that is not the name, a date, a
 *  serial number or something the question already settled. */
function mainDetail(table: LoadedTable, row: LoadedTable['rows'][number], view: ShortView, hide?: ReadonlySet<string>): string {
  const title = titleField(table)
  const dates = new Set(dateFields(table).map((f) => f.key))
  for (const f of table.fields) {
    if (f === title || dates.has(f.key) || f.type === 'number' || hide?.has(f.key)) continue
    if (view.asked.has(f.key) || view.known.has(f.key) || isSerialColumn(f.label)) continue
    const text = cellText(row.data[f.key]).replace(/\*/g, '')
    if (!text || isBlankish(text) || text.length > 60) continue
    return text
  }
  return ''
}

/** One row as the customer sees it: the name in bold, then the dates as
 *  a range, then every other filled column as "Label: value". With a
 *  short view, only the main detail and the asked columns. */
export function renderRow(
  table: LoadedTable,
  row: LoadedTable['rows'][number],
  view?: ShortView,
  /** Columns left out of what is shown (other days of a timetable). */
  hide?: ReadonlySet<string>,
): FoundRecord {
  const title = titleField(table)
  const { start, end } = startAndEnd(table)
  const dates = new Set(dateFields(table).map((f) => f.key))
  const parts: string[] = []
  const rawParts: string[] = []

  const s = start ? asDate(row.data[start.key]) : null
  const e = end ? asDate(row.data[end.key]) : null
  if (s && e && s !== e) parts.push(`${prettyDate(s)} – ${prettyDate(e)}`)
  else if (s) parts.push(prettyDate(s))

  for (const f of table.fields) {
    const raw = row.data[f.key]
    const text = cellText(raw)
    if (!text) continue
    rawParts.push(`${f.label}: ${text}`)
    if (f === title || f === start || f === end) continue
    if (isBlankish(text) || isSerialColumn(f.label) || hide?.has(f.key)) continue
    if (view && !view.asked.has(f.key)) continue
    // The month is already in the dates shown.
    if (s && monthOf(text) !== null && /month|മാസ/i.test(f.label)) continue
    parts.push(`${f.label}: ${formatCell(f, raw, dates.has(f.key))}`)
  }

  if (view) {
    const detail = mainDetail(table, row, view, hide)
    if (detail) parts.splice(s ? 1 : 0, 0, detail)
  }
  const name = title ? cellText(row.data[title.key]).replace(/\*/g, '') : ''
  const long = view ? parts.length > 1 : parts.length > ONE_LINE_MAX_PARTS
  const oneLine = name ? `*${name}*${parts.length ? ` — ${parts.join(' · ')}` : ''}` : parts.join(' · ')
  const line = !long ? oneLine : name ? [`*${name}*`, ...parts].join('\n') : parts.join('\n')
  return { line, raw: rawParts.join(' | ') }
}

// ── Ended rows ──────────────────────────────────────────────────────

/**
 * Whether a row has already ended, on the business's today.
 *
 * Owner, 2026-12-21: asked about a month's programmes, the assistant must
 * never offer one that has happened, and should say it ended — for every
 * business. Only schedule columns decide (the shared rule in
 * src/lib/data-store/schedule-dates.ts), so a doctor's "Joined on" or a
 * product's "Offer ends" never makes a row look over.
 *
 * Only an END column decides (Date To, End date, Last date, Valid till,
 * Expiry, Deadline — security review 2026-12-21): a course with just a
 * start date may run for months, and a product's "Batch date" is when it
 * was made. Without an end column nothing is ever marked. A row has ended
 * when every readable end date is before today.
 */
const END_NAME = /\b(to|till|until|end|ending|last|closing|valid|expir\w*|deadline)\b/

function endKeys(table: LoadedTable): string[] {
  const fields = dateFields(table)
  return scheduleDateKeys(fields.map((f) => ({ field_key: f.key, label: f.label, field_type: 'date' }))).filter((k) => {
    const f = fields.find((x) => x.key === k)
    return f ? END_NAME.test(`${f.label} ${f.key}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ')) : false
  })
}

function endedChecker(table: LoadedTable, today: string): {
  isEnded: (row: LoadedTable['rows'][number]) => boolean
  /** Has an end date that is today or later: still to come or running. */
  isOpenDated: (row: LoadedTable['rows'][number]) => boolean
} {
  const keys = endKeys(table)
  if (keys.length === 0) return { isEnded: () => false, isOpenDated: () => false }
  const datesOf = (row: LoadedTable['rows'][number]) =>
    keys.map((k) => asDate(row.data[k])).filter((d): d is string => d !== null)
  return {
    isEnded: (row) => {
      const dates = datesOf(row)
      return dates.length > 0 && dates.every((d) => d < today)
    },
    isOpenDated: (row) => datesOf(row).some((d) => d >= today),
  }
}

/** "Ended" beside the row's first line, which the customer sees too. */
function markEnded(record: FoundRecord): FoundRecord {
  const nl = record.line.indexOf('\n')
  const line = nl < 0 ? `${record.line} · Ended` : `${record.line.slice(0, nl)} · Ended${record.line.slice(nl)}`
  return { ...record, line }
}

const ENDED_NOTE =
  'Rows marked "Ended" have already finished (their dates are before today). Never offer them, and never ask for details to register for one. If the customer asked about one, say plainly that it has ended and when.'
const MORE_TO_COME_NOTE =
  ' Other rows in this table are still to come: if the customer wants what is next, search again with upcoming_only: true.'
const NOTHING_TO_COME_NOTE =
  ' Nothing in this table is still to come: say new dates are not announced yet and offer to let them know.'

// ── The search ──────────────────────────────────────────────────────

export const FLAT_FILTERS = 3

const plain = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')

/** has_value needs no value of its own: "who is free on Monday" is the column alone. */
function withDefaultValue(f: SearchFilter): SearchFilter {
  return f.match === 'has_value' && f.column && !f.value ? { ...f, value: 'yes' } : f
}

function asFilters(args: SearchArgs): { filters: SearchFilter[]; error: string | null } {
  // Only strings and numbers: a model-sent object such as {"toString":1}
  // would throw inside String() (found by the pre-push attack tests).
  const read = (f: Record<string, unknown>): SearchFilter => withDefaultValue({ column: plain(f.column), match: plain(f.match) || 'is', value: plain(f.value) })
  // The old list: incomplete items dropped, as they always were.
  const listed = (Array.isArray(args.filters) ? args.filters : [])
    .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object')
    .map(read)
    .filter((f) => f.column && f.value)
  // Flat conditions: a half-filled one is an error the model can correct,
  // never silently dropped (dropping it returns every row).
  const flat: SearchFilter[] = []
  const a = args as Record<string, unknown>
  for (let i = 1; i <= FLAT_FILTERS; i++) {
    const f = read({ column: a[`filter${i}_column`], match: a[`filter${i}_match`], value: a[`filter${i}_value`] })
    if (!f.column && !f.value) continue
    if (!f.column) return { filters: [], error: `filter${i} needs a column as well as a value.` }
    if (!f.value) return { filters: [], error: `filter${i} needs a value for "${f.column}".` }
    flat.push(f)
  }
  return { filters: [...listed, ...flat].slice(0, 8), error: null }
}

/** What this chat has settled on (the conversation notes' details) and the
 *  customer's newest message: a search keeps to it (narrowToFocus). */
export interface SearchFocus {
  subjects: readonly string[]
  message: string
}

// ── The day a timetable is asked about ──────────────────────────────

/** Sunday first, as Date.getUTCDay counts. Malayalam as word starts, so
 *  "ബുധനാഴ്ച" and "ബുധൻ" both count. */
const DAYS: ReadonlyArray<{ name: string; words: readonly string[]; starts: readonly string[] }> = [
  { name: 'Sunday', words: ['sunday', 'njayar', 'nyayar'], starts: ['ഞായ'] },
  { name: 'Monday', words: ['monday', 'thinkal', 'tinkal'], starts: ['തിങ്ക'] },
  { name: 'Tuesday', words: ['tuesday', 'tues', 'chovvazhcha'], starts: ['ചൊവ്വ'] },
  { name: 'Wednesday', words: ['wednesday', 'budhanazhcha', 'budanazhcha'], starts: ['ബുധ'] },
  { name: 'Thursday', words: ['thursday', 'thurs', 'thur', 'vyazhazhcha', 'vyazham'], starts: ['വ്യാഴ'] },
  { name: 'Friday', words: ['friday', 'velliyazhcha', 'vellyazhcha'], starts: ['വെള്ളിയാഴ്ച'] },
  { name: 'Saturday', words: ['saturday', 'shaniyazhcha', 'saniyazhcha'], starts: ['ശനിയാഴ്ച'] },
]
const TODAY_WORDS = new Set(['today', 'innu', 'ഇന്ന്'])
const TOMORROW_WORDS = new Set(['tomorrow', 'naale', 'nale', 'നാളെ'])
/** The customer wants more than one day: "any other day?", "which days?". */
const MORE_DAYS = /\b(other|another|day|days|week|else|vere|mattu|mattoru|not|illa|pattilla|pattula|eppozhokke|ethokke)\b|വേറെ|മറ്റ|ഏതൊക്കെ|ഇല്ല|പറ്റില്ല/iu

/** A day word that may also be a name or a thing ("Shani", "velli" is silver),
 *  or a day this table cannot tell ("mattannal"): the message may be about
 *  any day, so none is hidden — and never the day noted earlier. */
const UNSURE_DAY = /\b(shani|sani|velli|chovva|chowva|budhan|budan|azhcha|aazhcha|mattannal|mattanal)\b|ശനി|വെള്ളി|ആഴ്ച|മറ്റന്നാൾ/iu

function weekdayOf(today: string): number {
  const d = new Date(`${today}T12:00:00Z`)
  return Number.isNaN(d.getTime()) ? 0 : d.getUTCDay()
}

/** The days a text names, by weekday number. */
function daysNamed(text: string, today: string | null): Set<number> {
  const out = new Set<number>()
  for (const w of wordsOf(text)) {
    DAYS.forEach((d, i) => {
      if (d.words.includes(w) || d.starts.some((s) => w.startsWith(s))) out.add(i)
    })
    if (today && TODAY_WORDS.has(w)) out.add(weekdayOf(today))
    if (today && TOMORROW_WORDS.has(w)) out.add((weekdayOf(today) + 1) % 7)
  }
  return out
}

/** A column that is one day of a timetable ("MONDAY", "Mon"). */
function dayOfColumn(label: string): number | null {
  const words = wordsOf(label)
  if (words.length === 0 || words.length > 2) return null
  for (let i = 0; i < DAYS.length; i++) {
    const d = DAYS[i]
    if (words.some((w) => d.words.includes(w) || w === d.name.slice(0, 3).toLowerCase() || d.starts.some((s) => w.startsWith(s)))) return i
  }
  return null
}

/**
 * The one day this chat is about: named in the newest message ("timing on
 * Wednesday?", "naale?"), or else the newest noted detail that names one
 * day. None when the customer asks about other or several days.
 */
function dayOfChat(focus: SearchFocus, today: string): number | null {
  if (MORE_DAYS.test(focus.message)) return null
  const said = daysNamed(focus.message, today)
  if (said.size === 0 && UNSURE_DAY.test(focus.message)) return null
  if (said.size === 1) return [...said][0]
  if (said.size > 1) return null
  for (let i = focus.subjects.length - 1; i >= 0; i--) {
    const noted = daysNamed(focus.subjects[i], null)
    if (noted.size === 1) return [...noted][0]
  }
  return null
}

/** One condition of a search, or its words, and the rows it picks out. */
interface SearchTerm {
  ids: Set<string>
  value: string
  /** The column it is on; null for words, which look at every column. */
  field: string | null
  /** has_value says nothing about the subject. */
  checks: boolean
}

/**
 * The rows found, kept to what the chat is about.
 *
 * A detail counts only if it names some rows of this table but not all —
 * "Neurology", "Dr. Aruna Murty" — so a name, an age or a weekday in every
 * row changes nothing. Nothing is narrowed when the customer's newest
 * message names something else this table tells apart ("an ENT doctor?"):
 * then they changed the subject. Works for any table: doctors, courses,
 * products, properties.
 */
function narrowToFocus(
  table: LoadedTable,
  found: LoadedTable['rows'],
  focus: SearchFocus,
  terms: readonly SearchTerm[],
): { rows: LoadedTable['rows']; keptTo: string[] } | null {
  if (found.length === 0 || table.rows.length < 2 || focus.subjects.length === 0) return null
  // Each row's text normalised once, and each value counted once: a long
  // message on a big table must not stall the server (review 2026-12-24).
  const text = new Map(table.rows.map((r) => [r.id, norm(table.fields.map((f) => cellText(r.data[f.key])).join(' | '))]))
  const rowText = (r: LoadedTable['rows'][number]) => text.get(r.id) ?? ''
  const rowsOf = new Map<string, Set<string>>()
  const matching = (value: string) => {
    let ids = rowsOf.get(value)
    if (!ids) {
      const has = matcherFor(value)
      ids = new Set(table.rows.filter((r) => has(rowText(r))).map((r) => r.id))
      rowsOf.set(value, ids)
    }
    return ids
  }
  // The newest notes are last; they say most about now.
  const subjects = [...new Set(focus.subjects.map((s) => s.trim()).filter((s) => s.length >= 3 && !/^\d+$/.test(s)))]
    .slice(-12)
    .filter((s) => {
      const n = matching(s).size
      return n > 0 && n < table.rows.length
    })
  if (subjects.length === 0) return null
  const onSubject = new Set(subjects.flatMap((s) => [...matching(s)]))
  // The memory is a turn behind, so the search's own terms can show a new
  // subject ("Speciality is Cardiology" for "heart doctor?"). A term whose
  // rows are all off the subject changes it when it is in the subject's
  // own column, or names a whole value there ("ENT"). Part of a timing
  // ("02:00PM") does not: that is a question about the same subject.
  const byId = new Map(table.rows.map((r) => [r.id, r]))
  const cellsOf = new Map<string, Map<string, string>>()
  const cells = (r: LoadedTable['rows'][number]) => {
    let c = cellsOf.get(r.id)
    if (!c) {
      c = new Map(table.fields.map((f) => [f.key, norm(cellText(r.data[f.key]))]))
      cellsOf.set(r.id, c)
    }
    return c
  }
  // Naming another row's title ("Praveen") is a change of subject too.
  const title = titleField(table)
  const subjectFields = new Set<string>(title ? [title.key] : [])
  for (const s of subjects) {
    const has = matcherFor(s)
    for (const id of matching(s)) {
      const r = byId.get(id)
      if (r) for (const [k, v] of cells(r)) if (v && has(v)) subjectFields.add(k)
    }
  }
  for (const t of terms) {
    const list = [...t.ids].map((id) => byId.get(id)).filter((r): r is LoadedTable['rows'][number] => Boolean(r))
    if (list.length === 0 || list.some((r) => onSubject.has(r.id))) continue
    const has = matcherFor(t.value)
    const value = norm(t.value)
    const fieldsOf = (r: LoadedTable['rows'][number]) =>
      t.field ? [t.field] : [...cells(r)].filter(([, v]) => v && has(v)).map(([k]) => k)
    const inSubjectColumn = list.some((r) => fieldsOf(r).some((k) => subjectFields.has(k)))
    const wholeValue = list.every((r) => fieldsOf(r).some((k) => cells(r).get(k) === value))
    if (inSubjectColumn || wholeValue) return null
  }
  const changed = [...new Set(wordsOf(norm(focus.message)))].slice(0, 30).some((w) => {
    if (w.length < 3 || subjects.some((s) => textHas(s, w))) return false
    const n = matching(w).size
    return n > 0 && n <= table.rows.length / 2
  })
  if (changed) return null
  const kept = found.filter((r) => onSubject.has(r.id))
  if (kept.length === found.length) return null
  return { rows: kept, keptTo: subjects }
}

export function searchTable(
  tables: readonly LoadedTable[],
  args: SearchArgs,
  today: string,
  focus?: SearchFocus,
): SearchOutcome {
  const table = findTable(tables, typeof args.table === 'string' ? args.table : '')
  if (!table) {
    return {
      kind: 'error',
      error: `No table by that name. Tables you can search: ${tables.map((t) => `"${t.name}"`).join(', ') || 'none'}.`,
    }
  }

  const dates = new Set(dateFields(table).map((f) => f.key))
  const { filters, error: filterError } = asFilters(args)
  if (filterError) return { kind: 'error', error: filterError }
  const conditions: Array<{ field: SearchField; match: Match; value: string }> = []
  for (const f of filters) {
    const field = findColumn(table, f.column)
    if (!field) {
      return { kind: 'error', error: `"${table.name}" has no column "${f.column}". Its columns: ${table.fields.map((x) => x.label).join(', ')}.` }
    }
    const match = (MATCHES as readonly string[]).includes(f.match) ? (f.match as Match) : 'is'
    conditions.push({ field, match, value: f.value })
  }
  const words = typeof args.words === 'string' ? args.words.trim() : ''

  let rows = table.rows

  // Upcoming: not yet finished. The end date when there is one, so a
  // programme already under way still counts.
  const { start, end } = startAndEnd(table)
  const upcomingField =
    (table.upcomingBy && table.fields.find((f) => f.key === table.upcomingBy)) || end || start
  const upcoming = args.upcoming_only === true || Boolean(table.upcomingBy)
  if (upcoming && upcomingField) {
    rows = rows.filter((r) => {
      const d = asDate(r.data[upcomingField.key])
      return d !== null && d >= today
    })
  }

  // Ask first: the business wants this column chosen before anything is
  // listed. Not when the customer already named something to look for.
  if (table.askFirst && !words) {
    const ask = table.fields.find((f) => f.key === table.askFirst)
    if (ask && !conditions.some((c) => c.field.key === ask.key)) {
      const choices = choicesOf(rows, ask)
      if (choices.length > 1) {
        return {
          kind: 'needs',
          table: table.name,
          needs: ask.label,
          choices,
          note: `Before listing anything, ask the customer which ${ask.label} they want, offering these: ${choices.join(', ')}. Then search again with that ${ask.label}.`,
        }
      }
    }
  }

  const before = rows
  // Each term's rows worked out once: used for the list and, below, to
  // tell whether the customer changed the subject.
  const terms: SearchTerm[] = conditions.map((c) => ({
    ids: new Set(before.filter((r) => matchesFilter(r, c.field, c.match, c.value, today, dates.has(c.field.key))).map((r) => r.id)),
    value: c.value,
    field: c.field.key,
    checks: c.match !== 'has_value',
  }))
  if (words) {
    const has = matcherFor(words)
    terms.push({
      ids: new Set(before.filter((r) => has(norm(table.fields.map((f) => cellText(r.data[f.key])).join(' | ')))).map((r) => r.id)),
      value: words,
      field: null,
      checks: true,
    })
  }
  rows = rows.filter((r) => terms.every((t) => t.ids.has(r.id)))
  // Kept to what this chat is about (SP Fort, 2026-12-23).
  const focused = focus ? narrowToFocus(table, rows, focus, terms.filter((t) => t.checks)) : null
  const leftOut = focused ? rows.length - focused.rows.length : 0
  if (focused) rows = focused.rows

  // Soonest first when the rows have dates.
  if (start) {
    rows = [...rows].sort((a, b) => (asDate(a.data[start.key]) ?? '9999').localeCompare(asDate(b.data[start.key]) ?? '9999'))
  }

  // Ended rows go after the rest, so a long past never pushes what is
  // still to come out of the list shown (security review 2026-12-21).
  const { isEnded, isOpenDated } = endedChecker(table, today)
  rows = [...rows.filter((r) => !isEnded(r)), ...rows.filter((r) => isEnded(r))]

  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit) || DEFAULT_LIMIT))
  // Several long rows for an "available on …" question: a short list
  // (name, main detail, the asked column), then offer more. The owner's
  // choice for phone screens; one match still shows everything.
  const asked = new Set(conditions.filter((c) => c.match === 'has_value').map((c) => c.field.key))
  const shown = rows.slice(0, limit)
  // Long rows (a doctor with qualification and seven days of timings) are
  // brief unless the customer asked for one item's details: a wall of text
  // on a phone loses the customer (Hospital owner, 2026-12-12).
  const details = args.details === true
  const short = !details && shown.some((r) => renderRow(table, r).line.includes('\n'))
  const view: ShortView | undefined = short
    ? { asked, known: new Set(conditions.filter((c) => c.match !== 'has_value').map((c) => c.field.key)) }
    : undefined
  // A timetable with a column per day shows only the day this chat is
  // about (SP Fort, 2026-12-23: all six days sent for a Wednesday booking).
  const dayCols = new Map<string, number>()
  for (const f of table.fields) {
    const d = dayOfColumn(f.label)
    if (d !== null) dayCols.set(f.key, d)
  }
  // Not when the search itself is on a day column ("who is in on Friday").
  const onDayColumn = conditions.some((c) => dayCols.has(c.field.key))
  const chatDay = focus && dayCols.size >= 2 && !onDayColumn ? dayOfChat(focus, today) : null
  const day =
    chatDay !== null && [...dayCols.values()].includes(chatDay)
      ? { index: chatDay, hide: new Set([...dayCols].filter(([, d]) => d !== chatDay).map(([k]) => k)) }
      : null
  let anyEnded = false
  const records = shown.map((r) => {
    const record = renderRow(table, r, view, day?.hide)
    if (!isEnded(r)) return record
    anyEnded = true
    return markEnded(record)
  })

  const outcome: Extract<SearchOutcome, { kind: 'records' }> = {
    kind: 'records',
    table: table.name,
    matched: rows.length,
    shown: records.length,
    records,
    // Rows shown one detail per line get a blank line between them.
    list: records.map((r) => `- ${r.line}`).join(records.some((r) => r.line.includes('\n')) ? '\n\n' : '\n'),
    how_to_show: `Write ${RECORDS_PLACEHOLDER} on its own line where these should appear; it is replaced with these exact lines. Do not retype names, dates or amounts.${
      !short
        ? ''
        : records.length > 1
          ? ' Only the names and a main detail are shown. Keep the reply short: after the list, ask in one short line whether they want the timings, and which one they would like to know more about (its other details, such as qualification). Then search again with details: true for that one.'
          : ' Only the main detail is shown. Keep the reply short and conversational: offer the timings, and to tell them more about it (its other details, such as qualification); search again with details: true if they want either.'
    }`,
  }

  if (rows.length === 0) {
    // What there is instead — "no programme in November; there are some
    // in September and October" needs the months that do exist.
    const available: Record<string, string[]> = {}
    for (const c of conditions) {
      const vals =
        c.match === 'in_month' || (dates.has(c.field.key) && c.match === 'is')
          ? [
              ...new Set(
                before
                  .map((r) => asDate(r.data[c.field.key]))
                  .filter(Boolean)
                  .map((d) => MONTH_ENGLISH[+d!.slice(5, 7) - 1])
                  .map((m) => m.charAt(0).toUpperCase() + m.slice(1)),
              ),
            ]
          : choicesOf(before, c.field)
      if (vals.length > 0 && vals.length <= MAX_CHOICES) available[c.field.label] = vals
    }
    outcome.note = upcoming
      ? 'Nothing upcoming matches. Say so plainly; do not offer rows that were not returned.'
      : 'Nothing matches. Say so plainly; do not offer rows that were not returned.'
    // Not when the chat's subject emptied the list: the note then says
    // not to offer the others.
    if (Object.keys(available).length && !focused) outcome.available = available
  } else if (rows.length > records.length) {
    outcome.note = `Showing ${records.length} of ${rows.length}. Tell the customer there are more and ask how to narrow it down.`
  }
  if (focused) {
    const about = focused.keptTo.map((s) => `"${s.replace(/["\n\r]+/g, ' ').slice(0, 60)}"`).join(' / ')
    outcome.note =
      rows.length === 0
        ? `None of the rows found are for ${about}, which this chat is about. Do not offer the others as if they were; tell the customer what there is for ${about}, or search again for it.`
        : `${outcome.note ? `${outcome.note} ` : ''}Kept to what this chat is about (${about}); ${leftOut} other row${leftOut === 1 ? '' : 's'} left out.`
  }
  if (dayCols.size >= 2) {
    const todayName = DAYS[weekdayOf(today)].name
    const shownDay = day ? ` Only ${DAYS[day.index].name}'s timing is shown: the day this chat is about.` : ''
    outcome.note = `${outcome.note ? `${outcome.note} ` : ''}Today is ${todayName}.${shownDay}`
  }
  if (table.truncated) {
    outcome.note = `${outcome.note ? `${outcome.note} ` : ''}This table is very large and only its first rows were searched.`
  }
  if (anyEnded) {
    // "Not announced" only when nothing in the whole table is still to
    // come, not just nothing in the rows shown.
    const tail = shown.some(isOpenDated) ? '' : table.rows.some(isOpenDated) ? MORE_TO_COME_NOTE : NOTHING_TO_COME_NOTE
    outcome.note = `${outcome.note ? `${outcome.note} ` : ''}${ENDED_NOTE}${tail}`
  }
  return outcome
}

// ── The placeholder ─────────────────────────────────────────────────

const PLACEHOLDER = /\[\[\s*records\s*\]\]|\{\{\s*records\s*\}\}/gi

/** Every search result in what the tools returned this turn. */
export function searchResults(toolOutputs: readonly string[]): Array<Extract<SearchOutcome, { kind: 'records' }>> {
  const out: Array<Extract<SearchOutcome, { kind: 'records' }>> = []
  for (const o of toolOutputs) {
    try {
      const parsed = JSON.parse(o) as { kind?: string }
      if (parsed && parsed.kind === 'records') out.push(parsed as Extract<SearchOutcome, { kind: 'records' }>)
    } catch {
      /* not a search result */
    }
  }
  return out
}

/**
 * Puts the exact rows where the reply asked for them.
 *
 * The model writes [[records]]; this swaps in the lines the search
 * rendered, so a name, a date or a fee reaches the customer exactly as it
 * is stored. The last search is used — the one the reply is about. A
 * placeholder with no search behind it is removed rather than sent.
 */
export function fillRecordPlaceholders(reply: string, toolOutputs: readonly string[]): string {
  if (!PLACEHOLDER.test(reply)) return reply
  PLACEHOLDER.lastIndex = 0
  const results = searchResults(toolOutputs)
  const last = results[results.length - 1]
  const list = last && last.records.length ? last.list : ''
  return reply.replace(PLACEHOLDER, list).replace(/\n{3,}/g, '\n\n').trim()
}

/** A search's output (rows or a question to ask), as opposed to another
 *  tool's. Checked against row by row instead of as one block. */
export function isSearchOutput(output: string): boolean {
  try {
    const kind = (JSON.parse(output) as { kind?: unknown })?.kind
    return kind === 'records' || kind === 'needs'
  } catch {
    return false
  }
}

/** Each returned row as its own source unit, for checking a list the
 *  model typed itself: its line and its raw values. */
export function recordUnits(toolOutputs: readonly string[]): string[] {
  return searchResults(toolOutputs).flatMap((r) => r.records.map((rec) => `${rec.line} | ${rec.raw}`))
}

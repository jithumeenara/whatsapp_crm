/**
 * The saved answers of one confirmation, made safe to leave the server, and
 * the model the PDF is drawn from. Pure: the routes load the rows and the
 * form; everything decided about what may be shown is here, in one place.
 *
 * Two ways out of the server, one rule:
 *  - the lookup page gets the answers masked (ID and account numbers keep
 *    their last four digits, like the confirmation shown right after
 *    sending), because it draws them with the same component;
 *  - the PDF leaves such questions out altogether — a file is copied,
 *    forwarded and kept, so it never carries an ID or bank value, masked or not.
 * Hidden questions, passwords, files and signatures are in neither.
 */

import type { PublicFormField } from './public-form'
import { isMaskedAnswer, SKIP, confirmationView, shown, submittedText, type Answers, type ViewWords } from './confirmation-view'
import { isSensitiveQuestion } from './form-group'
import { maskValue } from '@/lib/verify/sheet-verify'

/** 'a•••@example.com': the first letter and the domain, nothing else. */
export function maskEmail(v: string): string {
  const at = v.lastIndexOf('@')
  if (at < 1) return maskValue(v)
  return `${v.slice(0, 1)}•••${v.slice(at)}`
}

const PERSONAL_HEADING = /address|birth|\bdob\b|date\s*of\s*birth/i

/** A detail that is shown to someone who proved only they know one phone number: phones, emails, addresses and birth dates are masked. */
export function maskPersonal(f: Pick<PublicFormField, 'key' | 'label' | 'columnLabel' | 'type'>, v: string): string | null {
  if (f.type === 'phone') return maskValue(v)
  if (f.type === 'email') return maskEmail(v)
  const words = [f.label, f.columnLabel, f.key.replace(/_/g, ' ')].filter((w): w is string => !!w)
  if (words.some((w) => PERSONAL_HEADING.test(w))) return '•'.repeat(Math.min(8, Math.max(4, v.length)))
  return null
}

export type AnswerMode = 'mask' | 'omit' | 'omit-masked'

const MAX_ANSWER_CHARS = 1500

function asAnswer(v: unknown): string | boolean | undefined {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (Array.isArray(v)) {
    const t = v.map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '')).filter(Boolean).join(', ')
    return t ? t.slice(0, MAX_ANSWER_CHARS) : undefined
  }
  if (typeof v === 'string') {
    const t = v.replace(/\r\n/g, '\n').trim().slice(0, MAX_ANSWER_CHARS)
    return t || undefined
  }
  return undefined
}

/** Answers per field, for the questions the form asks only. `how`:
 *  'mask' — sensitive answers masked, and phones, emails, addresses and birth
 *            dates masked too (the lookup page);
 *  'omit' — sensitive answers left out (the PDF the submitter gets);
 *  'omit-masked' — as 'omit', and the personal details masked as on the lookup page. */
export function safeAnswers(
  fields: readonly PublicFormField[],
  row: Record<string, unknown>,
  how: AnswerMode,
  only?: (key: string) => boolean,
): Answers {
  const out: Answers = {}
  for (const f of fields) {
    if (SKIP.has(f.type) || (only && !only(f.key)) || !(f.key in row)) continue
    const v = asAnswer(row[f.key])
    if (v === undefined) continue
    if (typeof v === 'string' && (isSensitiveQuestion(f) || isMaskedAnswer(f, v))) {
      if (how !== 'mask') continue
      out[f.key] = maskValue(v)
      continue
    }
    if (typeof v === 'string' && how !== 'omit') {
      const hidden = maskPersonal(f, v)
      if (hidden !== null) {
        out[f.key] = hidden
        continue
      }
    }
    out[f.key] = v
  }
  return out
}

/** The answers asked once, and one set per person, from the saved rows. */
export function splitRows(
  fields: readonly PublicFormField[],
  groupKeys: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
  how: AnswerMode,
): { shared: Answers; people: Answers[] } {
  const grouped = new Set(groupKeys)
  const first = rows[0] ?? {}
  const shared = safeAnswers(fields, first, how, (k) => !grouped.has(k))
  const people = grouped.size ? rows.map((r) => safeAnswers(fields, r, how, (k) => grouped.has(k))) : []
  return { shared, people }
}

export interface PdfWords extends ViewWords {
  confirmTitle: string
  detailsTitle: string
  reference: string
  dateTime: string
  registered: string
  peopleTitle(label: string): string
}

export interface PdfModel {
  lang: string
  rtl: boolean
  businessName: string
  businessLines: string[]
  title: string
  message: string | null
  reference: string | null
  referenceLabel: string
  when: string
  whenLabel: string
  detailsTitle: string
  summary: Array<{ label: string; value: string }>
  peopleTitle: string
  /** The people table: a heading row and one row per person, first column "#". */
  people: { headers: string[]; rows: string[][] } | null
}

export interface PdfModelInput {
  words: PdfWords
  lang: string
  rtl: boolean
  timeZone: string
  businessName: string
  businessLines: string[]
  title: string | null
  message: string | null
  fields: PublicFormField[]
  optionText(key: string, value: string): string
  groupLabel: string | null
  groupKeys: string[]
  nameKey: string | null
  summaryKeys: string[]
  personKeys: string[]
  showTime: boolean
  reference: string | null
  submittedAt: string | null
  rows: ReadonlyArray<Record<string, unknown>>
  /** From the lookup page: phones, emails, addresses and birth dates are left out. */
  masked?: boolean
}

/** What the PDF says. Questions that are sensitive are removed before the
 *  view is made, so none of them can come back through a business's own
 *  choice of summary or person columns. */
export function buildPdfModel(i: PdfModelInput): PdfModel {
  const fields = i.fields.filter((f) => !isSensitiveQuestion(f) && !SKIP.has(f.type))
  const { shared, people } = splitRows(fields, i.groupKeys, i.rows, i.masked ? 'omit-masked' : 'omit')
  const view = confirmationView({
    t: i.words,
    lang: i.lang,
    optionText: i.optionText,
    fields,
    groupKeys: i.groupKeys,
    summaryKeys: i.summaryKeys,
    personKeys: i.personKeys,
    shared,
    nameKey: i.nameKey && fields.some((f) => f.key === i.nameKey) ? i.nameKey : null,
    groupLabel: i.groupLabel,
  })
  const p = { t: i.words, lang: i.lang, optionText: i.optionText }
  const table = people.length
    ? {
        headers: ['#', view.nameField?.label ?? i.groupLabel ?? '', ...view.columns.map((c) => c.label), i.words.registered],
        rows: people.map((a, n) => [String(n + 1), view.personName(a, n), ...view.columns.map((c) => shown(c, a[c.key], p) || '—'), i.words.registered]),
      }
    : null
  return {
    lang: i.lang,
    rtl: i.rtl,
    businessName: i.businessName,
    businessLines: i.businessLines,
    title: i.title || i.words.confirmTitle,
    message: i.message,
    reference: i.reference,
    referenceLabel: i.words.reference,
    when: i.showTime ? submittedText(i.submittedAt, i.lang, i.timeZone) : '',
    whenLabel: i.words.dateTime,
    detailsTitle: i.words.detailsTitle,
    summary: view.summary.map(({ f, value }) => ({ label: f.label, value })),
    peopleTitle: i.groupLabel ? i.words.peopleTitle(i.groupLabel) : i.words.detailsTitle,
    people: table,
  }
}

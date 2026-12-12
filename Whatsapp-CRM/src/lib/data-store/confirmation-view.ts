/**
 * What a form's confirmation shows, from the answers that were sent. Pure,
 * so the confirmation page (in the browser), the lookup page and the PDF
 * (on the server) all read one definition of what is shown and what is
 * masked. Any business, any language; nothing here knows what a form is for.
 */

import type { PublicFormField } from './public-form'
import { isIdOrAccountColumn, maskValue } from '@/lib/verify/sheet-verify'

export type Answers = Record<string, string | boolean | undefined>

/** The words the view needs; the form's own strings satisfy it. */
export interface ViewWords {
  yes: string
  personN(label: string, n: number): string
}

export interface ConfirmationInput {
  t: ViewWords
  lang: string
  fields: PublicFormField[]
  optionText(key: string, value: string): string
  shared: Answers
  people: Answers[]
  groupLabel: string | null
  /** The questions asked per person (several people in one form). */
  groupKeys: string[]
  nameKey: string | null
  summaryKeys: string[]
  personKeys: string[]
}

/** Day first in English ("29 September 2026"): it reads the same everywhere. */
export const dateLocale = (lang: string) => (lang === 'en' ? 'en-GB' : lang)

export const SKIP = new Set(['section_header', 'html_block', 'file', 'image', 'signature', 'hidden', 'password'])

/** ID and account numbers are masked, judged by the heading, the column's
 *  own name and its key (a heading in another script still has an English
 *  key). A postal PIN code, or the account holder's name, is not a secret. */
export function isMaskedAnswer(f: Pick<PublicFormField, 'key' | 'label' | 'columnLabel' | 'type'>, answer: string): boolean {
  const words = [f.label, f.columnLabel, f.key.replace(/_/g, ' ')].filter((w): w is string => !!w)
  // Secrets whatever they look like.
  if (words.some((w) => /password|\botp\b/i.test(w))) return true
  // A choice ("Yes", "Savings") is never a number to hide.
  if (f.type === 'select' || f.type === 'radio' || f.type === 'boolean') return false
  // ID and account numbers are long numbers: words and short codes stay readable.
  if (answer.replace(/\D/g, '').length < 6) return false
  // A postal PIN code is an address, not a secret — unless the heading names an ID too.
  const strong = (w: string) => /aadha?a?r|\bpan\b|passport|ifsc|\bcard\b|account|\ba\s*c\b|voter|licen[cs]e/i.test(w)
  if (words.some((w) => /pin\s*code|postal/i.test(w)) && !words.some(strong)) return false
  return words.some((w) => isIdOrAccountColumn(w))
}

/** An answer as words: options in the reader's language, dates written
 *  out, yes for a tick, ID and account numbers masked. */
export function shown(f: PublicFormField, v: string | boolean | undefined, p: Pick<ConfirmationInput, 't' | 'lang' | 'optionText'>): string {
  if (v === undefined || v === '') return ''
  if (typeof v === 'boolean') return v ? p.t.yes : ''
  const text = String(v).trim()
  if (isMaskedAnswer(f, text)) return maskValue(text)
  if (f.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(text)) {
    try {
      return new Intl.DateTimeFormat(dateLocale(p.lang), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${text}T00:00:00Z`))
    } catch {
      return text
    }
  }
  if (f.type === 'select' || f.type === 'radio') return p.optionText(f.key, text)
  return text
}

/**
 * What the confirmation shows, from what was sent. `shared` and each
 * person hold only the questions that were asked (a question hidden by a
 * rule is not in them), so nothing that was not sent is ever shown.
 */
export function confirmationView(p: Pick<ConfirmationInput, 't' | 'lang' | 'optionText' | 'fields' | 'groupKeys' | 'summaryKeys' | 'personKeys' | 'shared' | 'nameKey' | 'groupLabel'>) {
  const byKey = new Map(p.fields.map((f) => [f.key, f]))
  const usable = (f: PublicFormField | undefined): f is PublicFormField => !!f && !SKIP.has(f.type)
  const personSet = new Set(p.groupKeys)

  // The summary: the business's choice, or every question asked once that has an answer.
  const summary = (p.summaryKeys.length ? p.summaryKeys.map((k) => byKey.get(k)) : p.fields.filter((f) => !personSet.has(f.key)))
    .filter(usable)
    .filter((f) => !personSet.has(f.key) && f.key in p.shared)
    .map((f) => ({ f, value: shown(f, p.shared[f.key], p) }))
    .filter((x) => x.value)

  // The people's columns: the business's choice, or their questions after the name.
  const columns = (p.personKeys.length ? p.personKeys.map((k) => byKey.get(k)) : p.fields.filter((f) => personSet.has(f.key) && f.key !== p.nameKey).slice(0, 6))
    .filter(usable)
    .filter((f) => personSet.has(f.key) && f.key !== p.nameKey)
  const nameField = p.nameKey ? byKey.get(p.nameKey) : undefined
  const personName = (a: Answers, i: number) =>
    (p.nameKey && typeof a[p.nameKey] === 'string' && String(a[p.nameKey]).trim()) || p.t.personN(p.groupLabel ?? '', i + 1).trim()
  return { summary, columns, nameField, personName }
}

/** When it was saved, in the business's own zone, with the zone named. */
export function submittedText(iso: string | null, lang: string, timeZone: string): string {
  if (!iso) return ''
  try {
    return new Intl.DateTimeFormat(dateLocale(lang), { timeZone, day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso))
  } catch {
    return ''
  }
}

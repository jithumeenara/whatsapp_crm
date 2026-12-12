/**
 * Loading one saved confirmation for the PDF and the lookup page. Server
 * only. Every read is inside the form's own table and account — a
 * reference or a record id from a stranger is never enough on its own.
 */

import { prisma } from '@/lib/db'
import { businessTimezone } from '@/lib/ai/human-date'
import { contentMatchesType, readAccountFile } from '@/lib/files/account-files'
import { displayRef } from './public-form'
import type { PublicFormField } from './public-form'
import { groupActive, personNameKey } from './form-group'
import { formLangList, langInfo, liveCopy, pickLang, type FormLang } from './form-i18n'
import { formStrings } from '@/components/data/form-strings'
import { publicFormSources, type PublicForm } from './public-form-server'
import { buildPdfModel, splitRows, type PdfModel } from './confirmation-data'
import type { LookupScope } from './confirmation-lookup'
import type { Answers } from './confirmation-view'
import type { PdfLogo } from './confirmation-pdf'

/** A group form holds at most this many rows (GROUP_HARD_MAX is 50); the bound is for safety. */
const MAX_ROWS = 200
const LOGO_MAX_BYTES = 2 * 1024 * 1024

export interface SavedRow {
  id: string
  created_at: Date
  data: Record<string, unknown>
}

const asData = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** The rows saved under one reference in this form's table, first person first. */
export async function loadRowsByRef(form: Pick<PublicForm, 'tableId' | 'accountId'>, publicRef: string): Promise<SavedRow[]> {
  const rows = await prisma.dataRecord.findMany({
    where: { table_id: form.tableId, account_id: form.accountId, public_ref: publicRef },
    orderBy: [{ batch_index: 'asc' }, { created_at: 'asc' }],
    take: MAX_ROWS,
    select: { id: true, created_at: true, data: true },
  })
  return rows.map((r) => ({ id: r.id, created_at: r.created_at, data: asData(r.data) }))
}

/** What the PDF link names: the record (in this form's table and account), its reference, and every row saved under it. */
export async function loadRowsByRecord(form: Pick<PublicForm, 'tableId' | 'accountId'>, recordId: string): Promise<{ ref: string; rows: SavedRow[] } | null> {
  const rec = await prisma.dataRecord.findFirst({
    where: { id: recordId, table_id: form.tableId, account_id: form.accountId },
    select: { public_ref: true },
  })
  if (!rec?.public_ref) return null
  const rows = await loadRowsByRef(form, rec.public_ref)
  return rows.length ? { ref: rec.public_ref, rows } : null
}

/** The group's question keys that this form still asks. */
export function groupKeysOf(form: PublicForm): string[] {
  const g = form.config.group
  return groupActive(g) ? g.person_keys.filter((k) => form.fields.some((f) => f.key === k)) : []
}

/** The language a link or a request asks for, if the form offers it. */
export function langFor(form: PublicForm, wanted: unknown): FormLang {
  return pickLang(form.config.languages, [typeof wanted === 'string' ? wanted : null])
}

/** The form's questions worded for `lang`, the way the page words them. */
export function wordedFields(form: PublicForm, copy: Record<string, string>): PublicFormField[] {
  return form.fields.map((f) => {
    const label = copy[`label:${f.key}`]
    return label ? { ...f, label, columnLabel: f.columnLabel ?? f.label } : f
  })
}

export function copyFor(form: PublicForm, lang: FormLang): Record<string, string> {
  if (!formLangList(form.config.languages).includes(lang)) return {}
  return liveCopy(form.config.copy, lang, publicFormSources(form), form.config.languages.main)
}

/** The business's own thank-you, or the plain one when it pipes answers in ({{…}}). */
function plainMessage(form: PublicForm, copy: Record<string, string>, fallback: string): string {
  const written = copy.success ?? form.config.success_message
  return written && !/\{\{|\{[a-z_]+\}/i.test(written) ? written : fallback
}

/** Everything the lookup page needs to draw the confirmation again: masked answers only. */
export async function lookupPayload(form: PublicForm, rows: SavedRow[], publicRef: string, lang: FormLang, scope: LookupScope = { kind: 'all' }) {
  const copy = copyFor(form, lang)
  const fields = wordedFields(form, copy)
  const groupKeys = groupKeysOf(form)
  const cp = form.config.confirm_page
  // One member's digits show the shared answers and that member only; the submitter's show everyone.
  const only = scope?.kind === 'person' ? scope.index : null
  const { shared, people: everyone } = splitRows(fields, groupKeys, rows.map((r) => r.data), 'mask')
  const people = only === null ? everyone : everyone.slice(only, only + 1)
  const shown = only === null ? rows : rows.slice(only, only + 1)
  const group = groupActive(form.config.group) ? form.config.group : null
  return {
    lang,
    fields,
    shared: shared as Answers,
    people,
    groupLabel: group ? (copy.group ?? group.label) : null,
    groupKeys,
    nameKey: group ? personNameKey(form.fields, group.person_keys) : null,
    summaryKeys: cp.summary_keys,
    personKeys: cp.person_keys,
    title: copy.ctitle ?? cp.title,
    reference: displayRef(publicRef, cp.ref_prefix),
    submittedAt: shown[0]?.created_at.toISOString() ?? null,
    timeZone: await businessTimezone(form.accountId),
    showTime: cp.show_time,
    allowPrint: cp.allow_print,
    message: plainMessage(form, copy, formStrings(lang, copy).thanks),
    copy,
  }
}

/** The business's logo, if the form names one that is a real PNG or JPEG. */
export async function loadLogo(form: PublicForm): Promise<PdfLogo | null> {
  const id = form.config.brand.logo_file_id
  if (!id) return null
  const file = await readAccountFile(form.accountId, id, LOGO_MAX_BYTES).catch(() => null)
  if (!file || (file.mime !== 'image/png' && file.mime !== 'image/jpeg') || !contentMatchesType(file.mime, file.bytes)) return null
  return { bytes: file.bytes, mime: file.mime }
}

/** The PDF's content for the saved rows, in `lang`. */
export async function pdfModelFor(form: PublicForm, rows: SavedRow[], publicRef: string, lang: FormLang, masked = false): Promise<PdfModel> {
  const copy = copyFor(form, lang)
  const words = formStrings(lang, copy)
  const cp = form.config.confirm_page
  const group = groupActive(form.config.group) ? form.config.group : null
  const timeZone = await businessTimezone(form.accountId)
  const b = form.brand
  const contact = b.contact
  return buildPdfModel({
    words,
    lang,
    rtl: langInfo(lang).rtl,
    timeZone,
    businessName: b.name ?? form.businessName ?? '',
    businessLines: [b.tagline, contact?.address, contact?.phone, contact?.email, contact?.website].filter((x): x is string => !!x),
    title: copy.ctitle ?? cp.title,
    message: plainMessage(form, copy, words.thanks),
    fields: wordedFields(form, copy),
    optionText: (key, value) => copy[`opt:${key}:${value.trim()}`] ?? value,
    groupLabel: group ? (copy.group ?? group.label) : null,
    groupKeys: groupKeysOf(form),
    nameKey: group ? personNameKey(form.fields, group.person_keys) : null,
    summaryKeys: cp.summary_keys,
    personKeys: cp.person_keys,
    showTime: cp.show_time,
    reference: displayRef(publicRef, cp.ref_prefix),
    submittedAt: rows[0]?.created_at.toISOString() ?? null,
    rows: rows.map((r) => r.data),
    masked,
  })
}

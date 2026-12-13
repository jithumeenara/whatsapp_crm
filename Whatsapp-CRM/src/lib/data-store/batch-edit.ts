/**
 * Editing one group (batch) of a public form together.
 *
 * The rows of one submission share a batch id (migration 149). What was
 * asked once on the form (programme, month, status…) is the same on every
 * row, so staff may change it for all rows in one action. What was asked
 * per person is not touched here, and neither is anything sensitive.
 *
 * Pure, so the route and the screen read the same rules.
 */

import { isSensitiveQuestion } from './form-group'
import { getFieldConfig, getSelectItems } from './types'
import { isSensitiveField } from './record-alert'

export interface BatchField {
  field_key: string
  label: string
  field_type: string
  /** The field's stored options (data_fields.options). When given, a choice is checked against them. */
  options?: unknown
}

/**
 * Only types whose value this file can check. Dates, phones, emails,
 * relations and multi-selects are refused: a group change would store them
 * unchecked on every row. Location fields are plain text answers.
 */
const EDITABLE = new Set(['text', 'textarea', 'select', 'radio', 'number', 'boolean', 'country', 'state', 'district', 'address'])

const MAX_TEXT = 2000
const MAX_LIST = 100

function sensitive(f: BatchField): boolean {
  return isSensitiveField(f) || isSensitiveQuestion({ key: f.field_key, label: f.label })
}

/** The fields one group can be changed on together: asked once, plain, not sensitive. */
export function sharedEditableFields<T extends BatchField>(fields: readonly T[], personKeys: readonly string[]): T[] {
  const per = new Set(personKeys)
  return fields.filter((f) => !per.has(f.field_key) && EDITABLE.has(f.field_type) && !sensitive(f))
}

export type BatchPatch = { ok: true; patch: Record<string, unknown> } | { ok: false; error: string }

function plain(v: unknown): unknown | undefined {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v.length <= MAX_TEXT ? v : undefined
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'boolean') return v
  if (Array.isArray(v) && v.length <= MAX_LIST && v.every((x) => typeof x === 'string' && x.length <= MAX_TEXT)) return v
  return undefined
}

/** The value for one field, checked against its type; undefined = not valid. Empty clears. */
function typed(f: BatchField, v: unknown): unknown | undefined {
  const base = plain(v)
  if (base === undefined) return undefined
  if (base === '') return ''
  switch (f.field_type) {
    case 'number': {
      if (typeof base === 'number') return base
      if (typeof base === 'string' && base.trim() !== '' && Number.isFinite(Number(base))) return Number(base)
      return undefined
    }
    case 'boolean':
      if (typeof base === 'boolean') return base
      return base === 'true' ? true : base === 'false' ? false : undefined
    case 'select':
    case 'radio': {
      if (f.options === undefined) return base
      if (typeof base !== 'string') return undefined
      const items = getSelectItems(f.options as never)
      // Options pulled live from another table cannot be checked here.
      if (items.length === 0) return getFieldConfig(f.options as never).source_table_id ? undefined : base
      return items.some((o) => o.value === base) ? base : undefined
    }
    case 'text':
    case 'textarea':
    case 'country':
    case 'state':
    case 'district':
    case 'address':
      return typeof base === 'string' ? base : undefined
    default:
      return undefined
  }
}

/** The change as sent, copied field by field through the allow-list. */
export function cleanBatchPatch(raw: unknown, editable: readonly BatchField[]): BatchPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Nothing to change was sent.' }
  const allowed = new Map(editable.map((f) => [f.field_key, f]))
  const patch: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    const field = allowed.get(key)
    if (!field) return { ok: false, error: `"${key.slice(0, 40)}" cannot be changed for a whole group.` }
    const value = typed(field, (raw as Record<string, unknown>)[key])
    if (value === undefined) return { ok: false, error: `The new value for "${field.label.slice(0, 40)}" is not valid.` }
    patch[key] = value
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'Nothing to change was sent.' }
  return { ok: true, patch }
}

/** A row's answers without ID numbers, bank details or secrets. */
export function withoutSensitive(data: Record<string, unknown>, fields: readonly BatchField[]): Record<string, unknown> {
  const hide = new Set(fields.filter((f) => sensitive(f) || f.field_type === 'password').map((f) => f.field_key))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data ?? {})) if (!hide.has(k)) out[k] = v
  return out
}

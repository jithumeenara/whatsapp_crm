/**
 * A Google Sheet knowledge entry, kept as rows as well as text.
 *
 * The text the model reads is one labelled line per row, and a model
 * counting or comparing inside prose gets it wrong ("how many seats in
 * MDP", "fee for course X"). So at sync time the parsed rows are stored
 * (ai_knowledge_sheet_rows, migration 215), and the same exact search the
 * Data Store tables use (table-search.ts) runs over them.
 *
 * Three jobs here:
 *  1. saveSheetSync — store the rows and say what changed since last time.
 *  2. loadSearchableSheets / searchSheetRows — the search side. The sheets
 *     it may reach are exactly those loadKnowledge lets through for a
 *     customer, so audience and the people-data guards (a list with a
 *     phone number or email per row) are the same decision, not a copy.
 *     Columns that look like identity numbers or secrets are left out.
 *  3. summarizeTextChange — "what changed" for a website re-sync.
 *
 * Wiring: loadSearchableSheets returns the same LoadedTable shape as
 * loadSearchableTables, so appending its result there makes search_records,
 * the prompt description and the "withhold these rows from knowledge text"
 * step all work for sheets too.
 */

import { prisma } from '@/lib/db'
import { localDate } from '@/lib/agents/zoned-time'
import { looksLikeContactList } from '@/lib/data-store/people-tables'
import { loadKnowledge } from './knowledge-store'
import { isNeverKnowledge } from './never-knowledge'
import { loadCompanyProfile } from './company-profile'
import type { SheetContent } from './google-sheet'
import { searchTable, type LoadedTable, type SearchArgs, type SearchOutcome } from './table-search'

/** Same ceiling the sheet reader uses. */
export const MAX_STORED_ROWS = 2_000
const MAX_CELL_CHARS = 500
const TTL_MS = 10_000
const CACHE_MAX = 200

// ── What changed ────────────────────────────────────────────────────

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function rowText(row: readonly string[]): string {
  return row.map((c) => (c ?? '').trim()).join('\u0001')
}

/**
 * Rows added / removed / changed between two reads of a sheet, as a short
 * sentence, or null when the rows are the same. Rows are matched by their
 * first column when every value there is filled and unique on both sides
 * (a course name, an id); otherwise as whole rows, where an edited row
 * counts as one removed and one added.
 */
export function summarizeSheetChange(
  before: { headers: readonly string[]; rows: ReadonlyArray<readonly string[]> },
  after: { headers: readonly string[]; rows: ReadonlyArray<readonly string[]> },
): string | null {
  const keyOf = (r: readonly string[]) => (r[0] ?? '').trim().toLowerCase()
  const unique = (rows: ReadonlyArray<readonly string[]>) => {
    const keys = rows.map(keyOf)
    return keys.every(Boolean) && new Set(keys).size === keys.length
  }

  let added = 0
  let removed = 0
  let changed = 0

  if (unique(before.rows) && unique(after.rows)) {
    const old = new Map(before.rows.map((r) => [keyOf(r), rowText(r)]))
    const seen = new Set<string>()
    for (const r of after.rows) {
      const k = keyOf(r)
      seen.add(k)
      const was = old.get(k)
      if (was === undefined) added++
      else if (was !== rowText(r)) changed++
    }
    for (const k of old.keys()) if (!seen.has(k)) removed++
  } else {
    const counts = new Map<string, number>()
    for (const r of before.rows) counts.set(rowText(r), (counts.get(rowText(r)) ?? 0) + 1)
    for (const r of after.rows) {
      const t = rowText(r)
      const n = counts.get(t) ?? 0
      if (n > 0) counts.set(t, n - 1)
      else added++
    }
    for (const n of counts.values()) removed += n
  }

  const parts: string[] = []
  if (added) parts.push(`${plural(added, 'row')} added`)
  if (removed) parts.push(`${removed} removed`)
  if (changed) parts.push(`${changed} changed`)
  const headersChanged = before.headers.map((h) => h.trim()).join('\u0001') !== after.headers.map((h) => h.trim()).join('\u0001')
  if (headersChanged) parts.push('columns changed')
  return parts.length ? parts.join(', ') : null
}

/** "120 characters added, 40 removed" — the middle part of the text that
 *  differs, by common start and end. Null when identical. */
export function summarizeTextChange(before: string | null | undefined, after: string | null | undefined): string | null {
  const a = before ?? ''
  const b = after ?? ''
  if (a === b) return null
  let start = 0
  const max = Math.min(a.length, b.length)
  while (start < max && a[start] === b[start]) start++
  let end = 0
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const removed = a.length - start - end
  const added = b.length - start - end
  const parts: string[] = []
  if (added > 0) parts.push(`${plural(added, 'character')} added`)
  if (removed > 0) parts.push(`${removed} removed`)
  return parts.join(', ') || 'Content changed'
}

// ── Storing ─────────────────────────────────────────────────────────

/** The sheet as stored: capped rows, capped cells, every row as wide as
 *  the header so columns stay aligned. */
export function capSheet(sheet: Pick<SheetContent, 'headers' | 'rows' | 'truncated'>) {
  const width = sheet.headers.length
  const rows = sheet.rows.slice(0, MAX_STORED_ROWS).map((r) =>
    Array.from({ length: width }, (_, i) => String(r[i] ?? '').trim().slice(0, MAX_CELL_CHARS)),
  )
  return {
    headers: sheet.headers.map((h) => String(h ?? '').trim().slice(0, 200)),
    rows,
    truncated: sheet.truncated || sheet.rows.length > MAX_STORED_ROWS,
  }
}

function asStrings(value: unknown): string[][] {
  return Array.isArray(value) ? value.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [])) : []
}

/**
 * Stores this read of a sheet entry's rows and returns what changed since
 * the stored read — null when nothing changed, or when there was no earlier
 * read to compare with (the first sync after this was introduced).
 * `accountId` is in every query, so an id from elsewhere reaches nothing.
 */
export async function saveSheetSync(args: {
  accountId: string
  itemId: string
  sheet: Pick<SheetContent, 'headers' | 'rows' | 'truncated'>
}): Promise<{ summary: string | null }> {
  const { accountId, itemId } = args
  const next = capSheet(args.sheet)
  const previous = await prisma.aiKnowledgeSheetRows.findFirst({
    where: { knowledge_id: itemId, account_id: accountId },
    select: { headers: true, rows: true },
  })
  const summary = previous
    ? summarizeSheetChange(
        { headers: asStrings([previous.headers])[0] ?? [], rows: asStrings(previous.rows) },
        next,
      )
    : null

  await prisma.aiKnowledgeSheetRows.upsert({
    where: { knowledge_id: itemId },
    create: {
      knowledge_id: itemId,
      account_id: accountId,
      headers: next.headers,
      rows: next.rows,
      row_count: next.rows.length,
      truncated: next.truncated,
    },
    update: { headers: next.headers, rows: next.rows, row_count: next.rows.length, truncated: next.truncated, updated_at: new Date() },
  })
  invalidateSearchableSheets(accountId)
  return { summary }
}

// ── Searching ───────────────────────────────────────────────────────

const cache = new Map<string, { at: number; value: LoadedTable[] }>()

export function invalidateSearchableSheets(accountId: string): void {
  cache.delete(accountId)
}

const NUMBER = /^-?\d[\d,]*(\.\d+)?$/

/** A stored sheet as a table the exact search can read. Columns that
 *  would be identity numbers or secrets are dropped; a column is a
 *  number column when every filled cell is a number. */
export function sheetToLoadedTable(input: {
  knowledgeId: string
  name: string
  purpose: string | null
  headers: readonly string[]
  rows: ReadonlyArray<readonly string[]>
  truncated: boolean
}): LoadedTable {
  const fields = input.headers
    .map((h, i) => ({ index: i, key: `c${i}`, label: (h || '').trim() || `Column ${i + 1}` }))
    .filter((f) => !isNeverKnowledge({ field_key: f.key, label: f.label, field_type: 'text' }))
    .map((f) => {
      const cells = input.rows.map((r) => String(r[f.index] ?? '').replace(/[₹$€£\s]|rs\.?|inr/gi, '')).filter(Boolean)
      const numeric = cells.length > 0 && cells.every((c) => NUMBER.test(c))
      return { index: f.index, key: f.key, label: f.label, type: numeric ? 'number' : 'text' }
    })
  return {
    tableId: input.knowledgeId,
    knowledgeId: input.knowledgeId,
    name: input.name,
    purpose: input.purpose,
    fields: fields.map(({ key, label, type }) => ({ key, label, type })),
    rows: input.rows.map((r, n) => ({
      id: String(n),
      data: Object.fromEntries(fields.map((f) => [f.key, String(r[f.index] ?? '')])),
    })),
    askFirst: null,
    upcomingBy: null,
    truncated: input.truncated,
  }
}

/**
 * The sheets the customer assistant may search: sheet entries that
 * loadKnowledge('customer') lets through (right audience, inside their
 * dates, not a list of people), whose rows are stored, and that still do
 * not read as a contact list by their rows.
 */
export async function loadSearchableSheets(accountId: string): Promise<LoadedTable[]> {
  const hit = cache.get(accountId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value

  const value: LoadedTable[] = []
  const config = await prisma.aiConfig.findUnique({ where: { account_id: accountId }, select: { id: true } })
  if (config) {
    const { documents } = await loadKnowledge(config.id, 'customer')
    const ids = documents.map((d) => d.id)
    if (ids.length > 0) {
      const items = await prisma.aiKnowledgeItem.findMany({
        where: { account_id: accountId, kind: 'sheet', id: { in: ids } },
        // A fixed order: the sheets are described in the shared (cached)
        // opening of the customer prompt.
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, description: true },
      })
      const stored = items.length
        ? await prisma.aiKnowledgeSheetRows.findMany({
            where: { account_id: accountId, knowledge_id: { in: items.map((i) => i.id) } },
            select: { knowledge_id: true, headers: true, rows: true, truncated: true },
          })
        : []
      for (const item of items) {
        const s = stored.find((x) => x.knowledge_id === item.id)
        if (!s) continue
        const rows = asStrings(s.rows)
        if (looksLikeContactList(rows.map((r) => r.join(' | ')).join('\n'))) continue
        value.push(
          sheetToLoadedTable({
            knowledgeId: item.id,
            name: item.name,
            purpose: item.description?.trim() || null,
            headers: asStrings([s.headers])[0] ?? [],
            rows,
            truncated: s.truncated,
          }),
        )
      }
    }
  }

  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(accountId, { at: Date.now(), value })
  return value
}

async function businessToday(accountId: string): Promise<string> {
  const profile = await loadCompanyProfile(accountId).catch(() => null)
  const zone = profile?.timezone?.trim() || 'Asia/Kolkata'
  return localDate(zone) ?? new Date().toISOString().slice(0, 10)
}

/** Exact search over the account's sheets, same arguments and results as
 *  search_records: `table` names the sheet, `filter1_*`…`filter3_*` (or the old `filters` list), `words`, `limit`.
 *  `matched` is the exact count. */
export async function searchSheetRows(accountId: string, args: SearchArgs): Promise<SearchOutcome> {
  const sheets = await loadSearchableSheets(accountId)
  if (sheets.length === 0) return { kind: 'error', error: 'This business has no sheets to search.' }
  return searchTable(sheets, args, await businessToday(accountId))
}

/**
 * The text of an uploaded Excel (.xlsx) workbook, for the knowledge base.
 *
 * Each visible sheet is read the way a Google Sheet is (google-sheet.ts
 * serializeSheet): the first filled row is the header, and every row below
 * it becomes one "Header: value | Header: value" line, with a blank line
 * between rows, so chunking keeps a row whole and a value never loses the
 * column it belongs to. The same column rule applies too: identity numbers
 * and secrets (Aadhaar, PAN, passwords, OTPs) are left out.
 *
 * Safety, because an .xlsx is a zip a stranger can build:
 *   - the real type is the bytes: a zip holding xl/workbook.xml (the first
 *     bytes were already checked by the caller with contentMatchesType);
 *   - a macro-enabled workbook (a vbaProject part) is refused, and no macro
 *     is ever read or run;
 *   - every part is inflated under a ceiling that does not trust the zip's
 *     own size claim (the same guard the Word reader uses), so a zip bomb is
 *     refused before the workbook library sees it;
 *   - a formula's code is never written, only the value Excel saved with it;
 *   - sheets, rows, columns, one cell and the total are all capped, and the
 *     cut is said out loud in the text.
 */

import ExcelJS from 'exceljs'
import { serializeSheet, type SheetContent } from './google-sheet'
import { keepWithNote } from './text-cap'
import { readEntryCapped, TOO_MUCH_TEXT, type CompressedEntry } from './file-extract'

/** Rows read from one sheet (the same ceiling as a Google Sheet). */
export const XLSX_MAX_ROWS = 2_000
const MAX_COLUMNS = 100
const MAX_SHEETS = 30
/** One cell. A pasted essay in a cell would swamp the sheet's other rows. */
const MAX_CELL_CHARS = 1_000
/**
 * What one part of the workbook (a sheet, the shared strings) may inflate
 * to, and what all of them may. Far above a real price list, far below
 * what hurts the server: a 3.4 MB upload holding a 38.8 MB sheet blocked
 * Node for 24 s and used about 890 MB, because the workbook library reads a
 * whole part into memory.
 */
const MAX_PART_BYTES = 6 * 1024 * 1024
const MAX_TOTAL_BYTES = 12 * 1024 * 1024

const NOT_EXCEL = 'That file is not really an Excel (.xlsx) workbook, whatever its name says. Check it is the right file.'
const UNREADABLE = 'That Excel file could not be opened. It may be damaged or password-protected.'
const TOO_BIG = 'That Excel file holds too much data to read in one go. Keep only the sheets and rows the assistant needs, or split it into parts.'
const MACROS = 'That workbook contains macros, which are never read. Save a copy as a plain .xlsx without macros and upload that.'
const NO_DATA = 'That workbook has no data to read. Each visible sheet needs a header row with rows of values below it.'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function dateText(d: Date): string {
  if (Number.isNaN(d.getTime())) return ''
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0
    ? day
    : `${day} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** What a cell shows, as plain text. Formulas give the value Excel saved, never their code. */
function cellText(value: ExcelJS.CellValue | undefined, depth = 0): string {
  if (value === null || value === undefined || depth > 3) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (value instanceof Date) return dateText(value)
  if (typeof value === 'object') {
    const v = value as unknown as Record<string, unknown>
    if ('error' in v) return ''
    if ('richText' in v && Array.isArray(v.richText)) {
      return (v.richText as Array<{ text?: unknown }>).map((r) => (typeof r.text === 'string' ? r.text : '')).join('')
    }
    if ('formula' in v || 'sharedFormula' in v) return cellText(v.result as ExcelJS.CellValue, depth + 1)
    if ('hyperlink' in v) return cellText(v.text as ExcelJS.CellValue, depth + 1) || String(v.hyperlink ?? '')
    if ('text' in v) return cellText(v.text as ExcelJS.CellValue, depth + 1)
  }
  return ''
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_CELL_CHARS ? `${flat.slice(0, MAX_CELL_CHARS)}…` : flat
}

function sheetContent(ws: ExcelJS.Worksheet): SheetContent | null {
  const width = Math.min(Math.max(ws.columnCount, 1), MAX_COLUMNS)
  let headers: string[] | null = null
  const rows: string[][] = []
  let truncated = false

  ws.eachRow({ includeEmpty: false }, (row) => {
    if (truncated) return
    const cells: string[] = []
    for (let c = 1; c <= width; c++) cells.push(oneLine(cellText(row.getCell(c).value)))
    if (cells.every((c) => c === '')) return
    if (!headers) {
      headers = cells
      return
    }
    if (rows.length >= XLSX_MAX_ROWS) {
      truncated = true
      return
    }
    rows.push(cells)
  })

  if (!headers || rows.length === 0) return null
  return { title: ws.name, headers, rows, truncated }
}

export async function extractXlsxText(bytes: Uint8Array): Promise<string> {
  const { default: JSZip } = await import('jszip')
  let zip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    throw new Error(NOT_EXCEL)
  }
  if (!zip.file('xl/workbook.xml')) throw new Error(NOT_EXCEL)
  if (Object.keys(zip.files).some((n) => /(^|\/)vbaProject\.bin$/i.test(n) || /^xl\/macrosheets\//i.test(n))) {
    throw new Error(MACROS)
  }

  // Inflate every part under a cap that counts real bytes, so a lying zip
  // header cannot make the workbook library expand gigabytes.
  let total = 0
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    try {
      total += (await readEntryCapped(entry as unknown as CompressedEntry, MAX_PART_BYTES)).length
    } catch (err) {
      if (err instanceof Error && err.message === TOO_MUCH_TEXT) throw new Error(TOO_BIG)
      console.error('[xlsx-extract] part not read:', err instanceof Error ? err.message : err)
      throw new Error(UNREADABLE)
    }
    if (total > MAX_TOTAL_BYTES) throw new Error(TOO_BIG)
  }

  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as unknown as ExcelJS.Buffer)
  } catch (err) {
    console.error('[xlsx-extract] workbook not read:', err instanceof Error ? err.message : err)
    throw new Error(UNREADABLE)
  }

  const visible = wb.worksheets.filter((ws) => ws.state === 'visible' || ws.state === undefined)
  const parts: string[] = []
  let read = 0
  for (const ws of visible) {
    if (read >= MAX_SHEETS) break
    const content = sheetContent(ws)
    if (!content) continue
    read += 1
    // The sheet's name leads its text, so a row read on its own still says where it is from.
    parts.push(serializeSheet(content, visible.length > 1 ? `Sheet: ${ws.name}` : null))
  }
  if (parts.length === 0) throw new Error(NO_DATA)
  const skipped = visible.length - read
  if (skipped > 0 && read >= MAX_SHEETS) {
    parts.push(`(Only the first ${MAX_SHEETS} sheets of this workbook are included.)`)
  }
  return keepWithNote(parts.join('\n\n').trim())
}

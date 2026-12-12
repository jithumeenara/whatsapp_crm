import { describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { extractFileText } from '../file-extract'
import { chunkDocument } from '../knowledge'
import { classifyUpload, UPLOAD_ACCEPT, UPLOAD_HINT } from './upload-limits'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

async function book(build: (wb: ExcelJS.Workbook) => void): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  build(wb)
  return new Uint8Array(await wb.xlsx.writeBuffer())
}
const file = (bytes: Uint8Array, name = 'fees.xlsx', type = XLSX_MIME) => new File([bytes as BlobPart], name, { type })

describe('XLSX upload', () => {
  it('is classified as a spreadsheet, offered in the picker, and .xls / .xlsm stay refused', () => {
    expect(classifyUpload('fees.xlsx', '')).toBe('xlsx')
    expect(classifyUpload('fees.bin', XLSX_MIME)).toBe('xlsx')
    expect(classifyUpload('old.xls', '')).toBe('old_office')
    expect(classifyUpload('macro.xlsm', '')).toBe('old_office')
    expect(UPLOAD_ACCEPT).toContain('.xlsx')
    expect(UPLOAD_ACCEPT).not.toContain('.xls,')
    expect(UPLOAD_HINT).toMatch(/XLSX/)
  })

  it('writes each row as "Header: value" lines, blank-line separated, so a row stays whole when chunked', async () => {
    const bytes = await book((wb) => {
      const ws = wb.addWorksheet('Courses')
      ws.addRow(['Course', 'Fee', 'Seats'])
      ws.addRow(['MBA', 10400, 30])
      ws.addRow(['Lean Six Sigma', 8500, 20])
    })
    const text = await extractFileText(file(bytes))
    expect(text).toContain('Course: MBA | Fee: 10400 | Seats: 30')
    expect(text).toContain('Course: Lean Six Sigma | Fee: 8500 | Seats: 20')
    expect(text.split('\n\n').filter((p) => p.includes('Course: MBA'))).toHaveLength(1)
    // chunkDocument keeps each labelled row together.
    const chunks = chunkDocument({ id: 'k1', title: 'Fees', content: text })
    expect(chunks.some((c) => c.text.includes('Course: MBA | Fee: 10400') && !c.text.includes('Lean Six Sigma'))).toBe(true)
  })

  it('uses a formula\'s saved result, never the formula, and reads dates and rich text', async () => {
    const bytes = await book((wb) => {
      const ws = wb.addWorksheet('Offers')
      ws.addRow(['Item', 'Price', 'Until', 'Note'])
      const r = ws.addRow(['Seat', 100, new Date(Date.UTC(2026, 11, 31)), ''])
      r.getCell(2).value = { formula: 'SUM(A1:A9)*1000', result: 5000 }
      r.getCell(4).value = { richText: [{ text: 'Early ' }, { text: 'bird' }] }
    })
    const text = await extractFileText(file(bytes))
    expect(text).toContain('Item: Seat | Price: 5000 | Until: 2026-12-31 | Note: Early bird')
    expect(text).not.toMatch(/SUM\(/)
  })

  it('reads every visible sheet with its name, and skips a hidden one', async () => {
    const bytes = await book((wb) => {
      const a = wb.addWorksheet('Fees')
      a.addRows([['Course', 'Fee'], ['MBA', 1]])
      const b = wb.addWorksheet('Hostel')
      b.addRows([['Room', 'Rent'], ['Single', 2]])
      const c = wb.addWorksheet('Internal')
      c.addRows([['Secret', 'Value'], ['staff only', 3]])
      c.state = 'hidden'
    })
    const text = await extractFileText(file(bytes))
    expect(text).toContain('Fees')
    expect(text).toContain('Course: MBA | Fee: 1')
    expect(text).toContain('Hostel')
    expect(text).toContain('Room: Single | Rent: 2')
    expect(text).not.toContain('staff only')
  })

  it('never writes an identity-number column into the text, as with Google Sheets', async () => {
    const bytes = await book((wb) => {
      const ws = wb.addWorksheet('People')
      ws.addRows([['Name', 'Aadhaar number', 'Course'], ['Asha', '123412341234', 'MBA']])
    })
    const text = await extractFileText(file(bytes))
    expect(text).toContain('Name: Asha | Course: MBA')
    expect(text).not.toContain('123412341234')
  })

  it('caps rows with a clear note', async () => {
    const bytes = await book((wb) => {
      const ws = wb.addWorksheet('Big')
      ws.addRow(['Code', 'Name'])
      for (let i = 1; i <= 2_100; i++) ws.addRow([`C${i}`, `Name ${i}`])
    })
    const text = await extractFileText(file(bytes))
    expect(text).toContain('Code: C2000 | Name: Name 2000')
    expect(text).not.toContain('Code: C2001 ')
    expect(text).toMatch(/Only the first 2,?000 rows/)
  })

  it('caps one cell, so a pasted essay cannot swamp the sheet', async () => {
    const bytes = await book((wb) => {
      const ws = wb.addWorksheet('Notes')
      ws.addRows([['Title', 'Body'], ['A', 'x'.repeat(5_000)]])
    })
    const text = await extractFileText(file(bytes))
    expect(text.length).toBeLessThan(3_000)
    expect(text).toContain('Title: A')
  })

  it('says so when a workbook holds no data', async () => {
    const bytes = await book((wb) => { wb.addWorksheet('Empty') })
    await expect(extractFileText(file(bytes))).rejects.toThrow(/no data|empty/i)
  })

  it('refuses a macro-enabled workbook, whatever the extension says', async () => {
    const bytes = await book((wb) => { wb.addWorksheet('S').addRows([['A'], ['1']]) })
    const zip = await JSZip.loadAsync(bytes)
    zip.file('xl/vbaProject.bin', new Uint8Array([1, 2, 3]))
    const withMacro = await zip.generateAsync({ type: 'uint8array' })
    await expect(extractFileText(file(withMacro))).rejects.toThrow(/macro/i)
    await expect(extractFileText(new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'm.xlsm'))).rejects.toThrow(/\.xlsx/)
  })

  it('refuses a renamed file: not a zip, and a zip that is not a workbook', async () => {
    await expect(extractFileText(file(new TextEncoder().encode('Course,Fee\nMBA,1\n')))).rejects.toThrow(/not really an Excel/)
    const zip = new JSZip()
    zip.file('word/document.xml', '<w:document/>')
    await expect(extractFileText(file(await zip.generateAsync({ type: 'uint8array' })))).rejects.toThrow(/not really an Excel/)
  })

  it('refuses a workbook whose parts inflate far beyond what was stored (zip bomb)', async () => {
    const bytes = await book((wb) => { wb.addWorksheet('S').addRows([['A'], ['1']]) })
    const zip = await JSZip.loadAsync(bytes)
    zip.file('xl/worksheets/sheet1.xml', `<worksheet>${'<c/>'.repeat(40_000_000 / 4)}</worksheet>`)
    const bomb = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
    await expect(extractFileText(file(bomb))).rejects.toThrow(/too (much|large|big)|could not be opened/i)
  }, 60_000)

  it('keeps refusing a legacy .xls with a clear reason', async () => {
    await expect(extractFileText(new File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], 'old.xls'))).rejects.toThrow(/\.xlsx/)
  })
})

import { describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { extractFileText } from '../file-extract'

/**
 * A 3.4 MB upload holding a 38.8 MB sheet part blocked Node for 24 s and used
 * about 890 MB of memory: it compresses ~11x, so the zip-ratio guard let it
 * through and the whole part was parsed. Each sheet / shared-strings part is
 * now capped at 6 MB once inflated, and all parts together at 12 MB — well
 * above a real price list, far below what hurts the server.
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const MB = 1024 * 1024
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'

/** Rows of varied numbers, so the part compresses like real data (about 10x), not like a bomb. */
function sheetXml(targetBytes: number): string {
  const parts = [HEAD]
  let size = HEAD.length
  for (let r = 1; size < targetBytes; r++) {
    const row = `<row r="${r}"><c r="A${r}"><v>${(r * 7919) % 100003}</v></c><c r="B${r}"><v>${(r * 104729) % 99991}</v></c><c r="C${r}"><v>${(r * 15485863) % 65537}</v></c></row>`
    parts.push(row)
    size += row.length
  }
  parts.push('</sheetData></worksheet>')
  return parts.join('')
}

async function book(sheetBytes: number[], extra: Record<string, string> = {}): Promise<File> {
  const z = new JSZip()
  const types = sheetBytes.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
  z.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${types}</Types>`)
  z.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
  z.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetBytes.map((_, i) => `<sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`)
  z.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetBytes.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`)
  sheetBytes.forEach((bytes, i) => z.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(bytes)))
  for (const [name, body] of Object.entries(extra)) z.file(name, body)
  const bytes = await z.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 1 } })
  return new File([bytes as BlobPart], 'big.xlsx', { type: XLSX_MIME })
}

describe('XLSX size ceilings', () => {
  it('refuses one sheet that inflates past 6 MB, quickly, without parsing it', async () => {
    const file = await book([8 * MB])
    expect(file.size).toBeLessThan(10 * MB) // an ordinary upload size: the size check alone would not stop it
    await import('../xlsx-extract') // load the workbook library first: its cold import is not what is being timed
    const t0 = Date.now()
    await expect(extractFileText(file)).rejects.toThrow(/too much data/i)
    expect(Date.now() - t0).toBeLessThan(5_000)
  }, 60_000)

  it('refuses a shared-strings part past 6 MB', async () => {
    const file = await book([200_000], { 'xl/sharedStrings.xml': `<sst>${'<si><t>abcdefghij</t></si>'.repeat(300_000)}</sst>` })
    await expect(extractFileText(file)).rejects.toThrow(/too much data/i)
  }, 60_000)

  it('refuses a workbook whose parts together pass 12 MB, though each is under 6 MB', async () => {
    const file = await book([5 * MB, 5 * MB, 5 * MB])
    await expect(extractFileText(file)).rejects.toThrow(/too much data/i)
  }, 60_000)

  it('still reads a sizeable sheet inside the ceilings, stopping at 2,000 rows with a note', async () => {
    const file = await book([3 * MB])
    const text = await extractFileText(file)
    expect(text).toMatch(/Only the first 2,?000 rows/)
  }, 60_000)
})

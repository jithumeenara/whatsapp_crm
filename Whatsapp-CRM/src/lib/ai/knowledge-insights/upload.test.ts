import { describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { extractDocxText, extractFileText } from '../file-extract'
import { classifyUpload, MAX_IMAGE_BYTES, MAX_UPLOAD_BYTES, uploadSizeProblem } from './upload-limits'

async function docx(bodyXml: string): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<Types/>')
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${bodyXml}</w:body></w:document>`)
  return zip.generateAsync({ type: 'uint8array' })
}
const p = (t: string) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`

describe('extractDocxText', () => {
  it('reads paragraphs in order, decoding entities', async () => {
    const bytes = await docx(`${p('Fees &amp; dates')}${p('MBA: Rs 10,400')}<w:p><w:pPr/></w:p>${p('Last line')}`)
    expect(await extractDocxText(bytes)).toBe('Fees & dates\n\nMBA: Rs 10,400\n\nLast line')
  })

  it('keeps tabs and line breaks inside a paragraph', async () => {
    const bytes = await docx('<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r></w:p>')
    expect(await extractDocxText(bytes)).toBe('A\tB\nC')
  })

  it('writes a table row on one line with cells divided by a bar', async () => {
    const cell = (t: string) => `<w:tc><w:tcPr/>${p(t)}</w:tc>`
    const bytes = await docx(`<w:tbl><w:tr><w:trPr/>${cell('Course')}${cell('Fee')}</w:tr><w:tr>${cell('MBA')}${cell('10,400')}</w:tr></w:tbl>`)
    expect(await extractDocxText(bytes)).toBe('Course | Fee\n\nMBA | 10,400')
  })

  it('refuses a zip that is not a Word file, and bytes that are not a zip', async () => {
    const zip = new JSZip(); zip.file('hello.txt', 'hi')
    await expect(extractDocxText(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(/no document text/)
    await expect(extractDocxText(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(/could not be opened/)
  })
})

describe('upload type and size', () => {
  it('classifies by name and type', () => {
    expect(classifyUpload('a.DOCX', '')).toBe('docx')
    expect(classifyUpload('scan.jpeg', 'image/jpeg')).toBe('image')
    expect(classifyUpload('x.exe', '')).toBe('unknown')
    expect(classifyUpload('old.doc', '')).toBe('old_office')
  })

  it('gives a clear message when a file or picture is too big', () => {
    expect(uploadSizeProblem('a.pdf', 'application/pdf', MAX_UPLOAD_BYTES)).toBeNull()
    expect(uploadSizeProblem('a.pdf', 'application/pdf', MAX_UPLOAD_BYTES + 1)).toMatch(/up to 10 MB/)
    expect(uploadSizeProblem('a.png', 'image/png', MAX_IMAGE_BYTES + 1)).toMatch(/up to 5 MB/)
  })

  it('refuses a file whose bytes are not what its name says', async () => {
    const fakePdf = new File([new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3])], 'prospectus.pdf', { type: 'application/pdf' })
    await expect(extractFileText(fakePdf)).rejects.toThrow(/not really a PDF/)
    const fakePng = new File([new Uint8Array([1, 2, 3, 4, 5, 6])], 'poster.png', { type: 'image/png' })
    await expect(extractFileText(fakePng)).rejects.toThrow(/not really a PNG/)
    const binaryTxt = new File([new Uint8Array([65, 0, 66, 0])], 'notes.txt', { type: 'text/plain' })
    await expect(extractFileText(binaryTxt)).rejects.toThrow(/binary/)
  })

  it('refuses an oversized file before reading it, and old Office formats', async () => {
    const big = { name: 'big.pdf', type: 'application/pdf', size: MAX_UPLOAD_BYTES + 1 } as File
    await expect(extractFileText(big)).rejects.toThrow(/10 MB/)
    await expect(extractFileText(new File([new Uint8Array([1])], 'x.doc'))).rejects.toThrow(/\.docx/)
    await expect(extractFileText(new File([new Uint8Array([1])], 'x.exe'))).rejects.toThrow(/isn't supported/)
  })

  it('reads a real docx through extractFileText', async () => {
    const bytes = await docx(p('Hello from Word'))
    const file = new File([bytes as BlobPart], 'policy.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    expect(await extractFileText(file)).toBe('Hello from Word')
  })

  it('asks for a Gemini key before reading a picture', async () => {
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], 'poster.png', { type: 'image/png' })
    await expect(extractFileText(png)).rejects.toThrow(/Gemini key/)
  })
})

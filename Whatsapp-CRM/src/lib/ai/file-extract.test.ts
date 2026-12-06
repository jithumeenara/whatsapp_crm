import { beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'

const h = vi.hoisted(() => ({
  configs: [] as Array<Record<string, unknown>>,
  failFirstWithThinking: false,
}))

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/ai/genai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel(params: { generationConfig: Record<string, unknown> }) {
      h.configs.push(params.generationConfig)
      return {
        generateContent: async () => {
          if (h.failFirstWithThinking && 'thinkingConfig' in params.generationConfig) {
            throw new Error('[400] Invalid thinking level: not supported')
          }
          return { response: { text: () => 'Fee list', usageMetadata: undefined } }
        },
      }
    }
  },
}))
vi.mock('./usage', () => ({ recordAiUsage: async () => {} }))

import { extractDocxText, ocrImageWithGemini } from './file-extract'

const WRAP = (body: string) => `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`
const p = (t: string) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`
const cell = (inner: string) => `<w:tc><w:tcPr/>${inner}</w:tc>`

async function docx(xml: string): Promise<Uint8Array> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<Types/>')
  zip.file('word/document.xml', xml)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

/** Rewrites the uncompressed size a zip's headers claim (local header and central directory). */
function declareSize(zip: Uint8Array, real: number, claimed: number): Uint8Array {
  const out = new Uint8Array(zip)
  const view = new DataView(out.buffer)
  let patched = 0
  for (let i = 0; i + 30 < out.length; i++) {
    if (view.getUint32(i, true) === 0x04034b50 && view.getUint32(i + 22, true) === real) { view.setUint32(i + 22, claimed, true); patched++ }
    if (view.getUint32(i, true) === 0x02014b50 && view.getUint32(i + 24, true) === real) { view.setUint32(i + 24, claimed, true); patched++ }
  }
  expect(patched).toBe(2)
  return out
}

describe('extractDocxText: zip bombs', () => {
  const big = WRAP(p('a'.repeat(3 * 1024 * 1024)))
  const realSize = new TextEncoder().encode(big).length

  it('refuses an entry that claims a small size but holds far more, before inflating it all', async () => {
    const honest = await docx(big)
    const lying = declareSize(honest, realSize, 50_000)
    // Without the guard JSZip inflates all 3 MB and only then throws "uncompressed data size mismatch".
    await expect(extractDocxText(lying)).rejects.toThrow(/too much text/)
  })

  it('refuses an entry whose own header shows a ratio over 100', async () => {
    await expect(extractDocxText(await docx(big))).rejects.toThrow(/too much text/)
  })

  it('refuses text over the cap even at a believable ratio', async () => {
    // Pseudo-random words compress about 2:1, so the ratio test is not what stops this.
    let seed = 7
    const words: string[] = []
    for (let i = 0; i < 60_000; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; words.push(seed.toString(36)) }
    const bytes = await docx(WRAP(p(words.join(' '))))
    await expect(extractDocxText(bytes, { maxXmlBytes: 100_000 })).rejects.toThrow(/too much text/)
  })

  it('still reads a normal, repetitive document', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => p(`Course ${i} fee is Rs ${10_000 + i}`)).join('')
    const text = await extractDocxText(await docx(WRAP(rows)))
    expect(text.startsWith('Course 0 fee is Rs 10000')).toBe(true)
    expect(text.split('\n\n')).toHaveLength(200)
  })

  it('is linear on tag-like junk with no closing bracket', async () => {
    const started = Date.now()
    let junk = ''
    for (let i = 0; i < 150_000; i++) junk += `<a${(i * 7919).toString(36)}`
    const text = await extractDocxText(await docx(`<w:body>${p('Hello')}${junk}`))
    expect(text).toBe('Hello')
    expect(Date.now() - started).toBeLessThan(3000)
  })
})

describe('extractDocxText: structure', () => {
  it('a table inside a table cell ends its own row, not the outer one', async () => {
    const inner = `<w:tbl><w:tr>${cell(p('x1'))}${cell(p('x2'))}</w:tr></w:tbl>`
    const outer = `<w:tbl><w:tr>${cell(p('A'))}${cell(`${p('B')}${inner}${p('after')}`)}${cell(p('C'))}</w:tr><w:tr>${cell(p('D'))}${cell(p('E'))}${cell(p('F'))}</w:tr></w:tbl>`
    const text = await extractDocxText(await docx(WRAP(outer)))
    expect(text).toBe('A | B x1 | x2 after | C\n\nD | E | F')
  })

  it('reads a text box once, not again from its fallback copy', async () => {
    const box = `<mc:AlternateContent><mc:Choice Requires="wps">${p('Admissions open')}</mc:Choice><mc:Fallback>${p('Admissions open')}</mc:Fallback></mc:AlternateContent>`
    const text = await extractDocxText(await docx(WRAP(`${p('Intro')}${box}${p('End')}`)))
    expect(text).toBe('Intro\n\nAdmissions open\n\nEnd')
  })

  it('does not take tab stop definitions for tabs', async () => {
    const para = '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t></w:r></w:p>'
    expect(await extractDocxText(await docx(WRAP(para)))).toBe('A\tB')
  })
})

describe('ocrImageWithGemini', () => {
  beforeEach(() => { h.configs = []; h.failFirstWithThinking = false })

  it('keeps Gemini 3 thinking low so it does not eat the output allowance', async () => {
    const text = await ocrImageWithGemini(new Uint8Array([1, 2, 3]), 'image/png', { geminiApiKey: 'k', model: 'gemini-3.6-flash' })
    expect(text).toBe('Fee list')
    expect(h.configs[0]).toMatchObject({ maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: 'low' } })
  })

  it('sends no thinking setting to a model that does not take one', async () => {
    await ocrImageWithGemini(new Uint8Array([1]), 'image/png', { geminiApiKey: 'k', model: 'gemini-2.5-flash' })
    expect(h.configs[0]).not.toHaveProperty('thinkingConfig')
  })

  it('retries once without it when the model refuses the setting', async () => {
    h.failFirstWithThinking = true
    const text = await ocrImageWithGemini(new Uint8Array([1]), 'image/png', { geminiApiKey: 'k', model: 'gemini-3.6-flash' })
    expect(text).toBe('Fee list')
    expect(h.configs).toHaveLength(2)
    expect(h.configs[1]).not.toHaveProperty('thinkingConfig')
  })
})

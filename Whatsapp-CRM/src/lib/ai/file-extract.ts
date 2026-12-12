/**
 * Pulls plain text out of an uploaded knowledge document.
 *
 * PDFs go to `./pdf-extract`, which tries the file's own text layer
 * first and, when there isn't one — a scan — reads the pages with
 * Gemini instead. Word (.docx) files are read from their XML, pictures
 * (PNG, JPG, WebP) are read by Gemini, everything else as UTF-8 text.
 * The real type is checked from the first bytes and the size per kind.
 *
 * That split is deliberate: the text layer is the original characters
 * and is exact, while OCR is a model reading a picture. Anything with
 * real text keeps using its real text.
 */

import type { PdfReadOptions } from './pdf-extract'
import { keepWithNote } from './text-cap'
import {
  classifyUpload, IMAGE_TYPES, extensionOf, uploadSizeProblem, UPLOAD_HINT, type UploadKind,
} from './knowledge-insights/upload-limits'

export const SUPPORTED_UPLOAD_HINT = `Supported: ${UPLOAD_HINT}.`

/** The text inside a .docx can be far larger than the file (it is zipped
 *  XML), so reading is capped before it is expanded, not after. */
const MAX_DOCX_XML_BYTES = 30 * 1024 * 1024
const IMAGE_OCR_TIMEOUT_MS = 90_000
const IMAGE_OCR_MAX_TOKENS = 16_384

const IMAGE_PROMPT = [
  'Transcribe all the text in this picture to plain text, exactly as it appears.',
  '',
  'Rules:',
  '- Output only the transcription. No preamble, no commentary, no description of the picture.',
  '- Do not correct, rephrase, translate or shorten anything. Copy the words as written, in the language they are written in.',
  '- Keep the reading order, headings and line breaks. Render a table as plain rows, one per line, columns separated by " | ".',
  '- If a word, figure or line is genuinely unreadable, write [unreadable] in its place. Never guess a number, a date, an amount or a name.',
  '- If the picture holds no text at all, write [no text].',
  '',
  'The transcription will be quoted to customers as fact, so an honest gap is far better than a plausible invention.',
].join('\n')

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m
  })
}

export const TOO_MUCH_TEXT = 'That Word file holds too much text to read in one go. Split it into parts.'
/** A real document's XML squeezes 5 to 20 times; a zip bomb squeezes thousands of times. */
const MAX_DOCX_RATIO = 100
/** Below this, a high ratio is harmless (a tiny, repetitive document) and is not judged. */
const RATIO_FREE_BYTES = 64 * 1024

export interface CompressedEntry {
  _data?: { compressedSize?: number; uncompressedSize?: number }
  internalStream: (type: 'uint8array') => {
    on: (evt: string, fn: (...args: any[]) => void) => unknown // eslint-disable-line @typescript-eslint/no-explicit-any
    pause: () => unknown
    resume: () => unknown
  }
}

/**
 * Inflates one zip entry while counting the bytes, and stops (without
 * inflating the rest) as soon as the output passes `maxBytes` or passes
 * MAX_DOCX_RATIO times what was stored. The zip header's own size claim is
 * never trusted: JSZip only compares it with the real size after it has
 * inflated everything, which is too late for a bomb.
 */
export function readEntryCapped(entry: CompressedEntry, maxBytes: number): Promise<Uint8Array> {
  const stored = entry._data?.compressedSize
  const declared = entry._data?.uncompressedSize
  if (typeof declared === 'number' && declared > maxBytes) return Promise.reject(new Error(TOO_MUCH_TEXT))
  if (typeof declared === 'number' && declared > RATIO_FREE_BYTES && typeof stored === 'number' && declared > Math.max(1, stored) * MAX_DOCX_RATIO) {
    return Promise.reject(new Error(TOO_MUCH_TEXT))
  }
  const limit = typeof stored === 'number'
    ? Math.min(maxBytes, Math.max(RATIO_FREE_BYTES, stored * MAX_DOCX_RATIO))
    : maxBytes
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let total = 0
    let settled = false
    const helper = entry.internalStream('uint8array')
    helper.on('data', (chunk: Uint8Array) => {
      if (settled) return
      total += chunk.length
      if (total > limit) {
        settled = true
        helper.pause()
        reject(new Error(TOO_MUCH_TEXT))
        return
      }
      chunks.push(chunk)
    })
    helper.on('error', (err: unknown) => {
      if (settled) return
      settled = true
      reject(err instanceof Error ? err : new Error(String(err)))
    })
    helper.on('end', () => {
      if (settled) return
      settled = true
      const out = new Uint8Array(total)
      let at = 0
      for (const c of chunks) { out.set(c, at); at += c.length }
      resolve(out)
    })
    helper.resume()
  })
}

/**
 * The text of a .docx: its paragraphs in order, blank-line separated,
 * with table rows on one line, cells divided by " | ". Reads
 * word/document.xml with JSZip (already a dependency of exceljs); no new
 * package. Throws a plain-words error for a damaged, non-Word or
 * suspiciously over-compressed zip.
 */
export async function extractDocxText(bytes: Uint8Array, opts: { maxXmlBytes?: number } = {}): Promise<string> {
  const maxBytes = opts.maxXmlBytes ?? MAX_DOCX_XML_BYTES
  const { default: JSZip } = await import('jszip')
  let zip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    throw new Error('That Word file could not be opened. It may be damaged or password-protected.')
  }
  const entry = zip.file('word/document.xml')
  if (!entry) throw new Error('That does not look like a Word (.docx) file: it has no document text.')
  let raw: Uint8Array
  try {
    raw = await readEntryCapped(entry as unknown as CompressedEntry, maxBytes)
  } catch (err) {
    if (err instanceof Error && err.message === TOO_MUCH_TEXT) throw err
    console.error('[file-extract] docx entry not read:', err instanceof Error ? err.message : err)
    throw new Error('That Word file could not be opened. It may be damaged or password-protected.')
  }
  const xml = new TextDecoder('utf-8').decode(raw)
  const text = paragraphsOfDocument(xml).filter((p) => p.trim()).join('\n\n')
  return keepWithNote(text.trim())
}

const TAG_NAME = /^[A-Za-z][\w:.-]*/

type Frame =
  | { kind: 'p'; text: string }
  | { kind: 'tc'; lines: string[] }
  | { kind: 'tr'; cells: string[] }

/**
 * One linear pass over the tags (no backtracking across rows), so a table
 * inside a table cell ends its own row and not the outer one. Text in
 * `mc:Fallback` is skipped: Word writes a text box twice, once for modern
 * readers and once as a fallback copy.
 */
function paragraphsOfDocument(xml: string): string[] {
  const doc: string[] = []
  const stack: Frame[] = []
  let skip = 0

  const sink = (line: string) => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const f = stack[i]
      if (f.kind === 'tc') { f.lines.push(line); return }
    }
    doc.push(line)
  }

  // Tags are found with indexOf, one after the other: each character is
  // looked at a bounded number of times, whatever the file contains.
  let pos = 0
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) break
    const gt = xml.indexOf('>', lt + 1)
    if (gt === -1) break
    pos = gt + 1
    let tag = xml.slice(lt + 1, gt)
    const closing = tag.startsWith('/')
    if (closing) tag = tag.slice(1)
    const nameMatch = TAG_NAME.exec(tag)
    if (!nameMatch) continue
    const name = nameMatch[0]
    const selfClosing = tag.endsWith('/')
    const attrs = tag.slice(name.length, selfClosing ? -1 : undefined)

    if (name === 'mc:Fallback') {
      if (selfClosing) continue
      skip += closing ? -1 : 1
      if (skip < 0) skip = 0
      continue
    }
    if (skip > 0) continue

    if (closing) {
      if (name === 'w:p') {
        const top = stack[stack.length - 1]
        if (top?.kind === 'p') { stack.pop(); sink(top.text) }
      } else if (name === 'w:tc') {
        const top = stack[stack.length - 1]
        if (top?.kind === 'tc') {
          stack.pop()
          const cell = top.lines.join(' ').replace(/\s+/g, ' ').trim()
          const row = stack[stack.length - 1]
          if (row?.kind === 'tr') row.cells.push(cell)
          else sink(cell)
        }
      } else if (name === 'w:tr') {
        const top = stack[stack.length - 1]
        if (top?.kind === 'tr') { stack.pop(); sink(top.cells.join(' | ')) }
      }
      continue
    }

    if (name === 'w:p') {
      if (!selfClosing) stack.push({ kind: 'p', text: '' })
      else sink('')
    } else if (name === 'w:tc') {
      if (!selfClosing) stack.push({ kind: 'tc', lines: [] })
    } else if (name === 'w:tr') {
      if (!selfClosing) stack.push({ kind: 'tr', cells: [] })
    } else if (name === 'w:t') {
      if (selfClosing) continue
      const end = xml.indexOf('</w:t>', pos)
      if (end === -1) break
      const top = stack[stack.length - 1]
      if (top?.kind === 'p') top.text += decodeXml(xml.slice(pos, end))
      pos = end + '</w:t>'.length
    } else if (name === 'w:tab' && selfClosing && attrs.trim() === '') {
      const top = stack[stack.length - 1]
      if (top?.kind === 'p') top.text += '\t'
    } else if (name === 'w:br' && selfClosing) {
      const top = stack[stack.length - 1]
      if (top?.kind === 'p') top.text += '\n'
    }
  }
  return doc
}

/** Reads the words in a picture with Gemini. Needs the account's Gemini key. */
export async function ocrImageWithGemini(
  bytes: Uint8Array,
  mimeType: string,
  opts: PdfReadOptions,
): Promise<string> {
  if (!opts.geminiApiKey) {
    throw new Error('Save a Gemini key in Settings > AI to read text from pictures.')
  }
  const [{ GoogleGenerativeAI }, { recordAiUsage }, { tokensFromGemini }, { thinkingConfigFor, isThinkingRejection }] = await Promise.all([
    import('@/lib/ai/genai'), import('./usage'), import('./pricing'), import('./reasoning'),
  ])
  const model = opts.model || 'gemini-3.6-flash'
  const startedAt = Date.now()
  const contents = [{ role: 'user' as const, parts: [{ inlineData: { mimeType, data: Buffer.from(bytes).toString('base64') } }, { text: IMAGE_PROMPT }] }]
  // Gemini 3 thinks before it answers by default, and that thinking is
  // counted inside maxOutputTokens: on a long page it can eat the whole
  // allowance and leave a cut-off transcription. Transcribing needs
  // reading, not reasoning, so the thinking level is kept low.
  const generate = (withThinking: boolean) =>
    new GoogleGenerativeAI(opts.geminiApiKey!).getGenerativeModel(
      {
        model,
        generationConfig: {
          maxOutputTokens: IMAGE_OCR_MAX_TOKENS,
          ...((withThinking ? thinkingConfigFor(model, 'low') : undefined) ?? {}),
        },
      },
      { timeout: IMAGE_OCR_TIMEOUT_MS },
    ).generateContent({ contents })
  let result
  try {
    result = await generate(true)
  } catch (err) {
    // A model that refuses the thinking setting costs one retry, not the feature.
    if (!isThinkingRejection(err)) throw err
    result = await generate(false)
  }
  if (opts.accountId) {
    const usage = result.response.usageMetadata
    void recordAiUsage({
      accountId: opts.accountId, provider: 'gemini', model, feature: 'image_reading',
      tokens: usage ? tokensFromGemini(usage) : undefined, latencyMs: Date.now() - startedAt,
    })
  }
  const text = (result.response.text() ?? '').trim()
  if (!text || /^\[no text\]$/i.test(text)) throw new Error('No text could be read from that picture.')
  return keepWithNote(text)
}

/** The first bytes agree with what the name and type claim. */
async function bytesMatch(kind: UploadKind, mime: string, bytes: Uint8Array): Promise<boolean> {
  const { contentMatchesType } = await import('@/lib/files/account-files')
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  switch (kind) {
    case 'pdf': return contentMatchesType('application/pdf', buf)
    case 'docx': return contentMatchesType('application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf)
    case 'xlsx': return contentMatchesType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf)
    case 'image': return contentMatchesType(mime, buf)
    default: return contentMatchesType('text/plain', buf)
  }
}

export async function extractFileText(file: File, opts: PdfReadOptions = {}): Promise<string> {
  const ext = extensionOf(file.name)
  const kind = classifyUpload(file.name, file.type)

  if (kind === 'old_office') {
    throw new Error(
      ext === '.xlsm' || ext === '.xlsb'
        ? `Excel files with macros (${ext}) are not supported. Save a copy as .xlsx, which holds no macros. ${SUPPORTED_UPLOAD_HINT}`
        : `Only Word .docx and Excel .xlsx files are supported, not ${ext}. Save it as .docx or .xlsx, or export it as PDF. ${SUPPORTED_UPLOAD_HINT}`,
    )
  }
  if (kind === 'unknown') throw new Error(`That file type isn't supported. ${SUPPORTED_UPLOAD_HINT}`)

  const tooBig = uploadSizeProblem(file.name, file.type, file.size)
  if (tooBig) throw new Error(tooBig)

  const bytes = new Uint8Array(await file.arrayBuffer())
  const imageMime = IMAGE_TYPES[ext] ?? file.type.toLowerCase()
  // The real type is read from the bytes: a renamed file is refused, not guessed at.
  if (!(await bytesMatch(kind, imageMime, bytes))) {
    throw new Error(
      kind === 'text' || kind === 'html'
        ? 'That file looks like binary data, not text. Check it is the right file.'
        : `That file is not really ${kind === 'docx' ? 'a Word (.docx)' : kind === 'xlsx' ? 'an Excel (.xlsx)' : kind === 'pdf' ? 'a PDF' : 'a PNG, JPG or WebP picture'}, whatever its name says. Check it is the right file.`,
    )
  }

  if (kind === 'pdf') {
    const { readPdf } = await import('./pdf-extract')
    const { text } = await readPdf(bytes, { ...opts, label: file.name })
    return text
  }
  if (kind === 'docx') return extractDocxText(bytes)
  if (kind === 'xlsx') {
    const { extractXlsxText } = await import('./xlsx-extract')
    return extractXlsxText(bytes)
  }
  if (kind === 'image') return ocrImageWithGemini(bytes, imageMime, opts)
  if (kind === 'html') {
    const { htmlToText } = await import('./web-extract')
    return htmlToText(await file.text())
  }
  return keepWithNote(await file.text())
}

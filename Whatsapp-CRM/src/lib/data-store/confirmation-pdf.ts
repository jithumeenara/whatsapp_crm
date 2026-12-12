/**
 * A form confirmation as a PDF, made on the server with pdfkit (the same
 * writer and per-script fonts as the reports: Latin, Malayalam, Devanagari,
 * Tamil, Telugu, Kannada, Bengali and Arabic — see reports/pdf/fonts.ts).
 *
 * Bounded on purpose: it is reachable from a public link, so the work is
 * capped (people, text per cell, time to build, size of the file).
 * What goes in is decided in confirmation-data.ts; this file only draws it.
 */

import PDFDocument from 'pdfkit'
import { imageProblem } from '@/lib/files/image-size'
import { pdfkitProblem } from '@/lib/reports/pdf/logo-check'
import { line, paragraph } from '@/lib/reports/pdf/text'
import { UNSAFE_NAME_CHARS } from '@/lib/auth/person-name'
import type { PdfModel } from './confirmation-data'

export interface PdfLogo {
  bytes: Buffer
  mime: 'image/png' | 'image/jpeg'
}

export const PDF_MAX_BYTES = 2 * 1024 * 1024
export const PDF_TIMEOUT_MS = 15_000
const MAX_PEOPLE = 200
const MAX_SUMMARY = 80

const M = 40
const W = 595.28
const H = 841.89
const CW = W - 2 * M
const FOOT = 40

const INK = '#1f2937'
const MUTED = '#6b7280'
const BRAND = '#0f766e'
const SOFT = '#ecfdf5'
const RULE = '#a7f3d0'

const UNSAFE = new RegExp(`${UNSAFE_NAME_CHARS.source}+`, 'g')
/** Control characters and direction overrides go: one in a name could reorder what follows it. */
const clean = (s: string, max: number) => s.replace(UNSAFE, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max)

/** The logo, only if the PDF writer can really use it. */
export function usableLogo(logo: PdfLogo | null): PdfLogo | null {
  if (!logo) return null
  const problem = imageProblem(logo.mime, logo.bytes) ?? pdfkitProblem(logo.bytes)
  if (problem) {
    console.error('[confirmation-pdf] logo skipped:', problem)
    return null
  }
  return logo
}

/** The drawing is synchronous, so the limit is checked between its steps; the writing out is raced against the same time. */
export async function buildConfirmationPdf(model: PdfModel, logoIn: PdfLogo | null, opts: { timeoutMs?: number } = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? PDF_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  const tooLong = () => new Error('The PDF took too long to build.')
  const checkTime = () => {
    if (Date.now() > deadline) throw tooLong()
  }
  const rtl = model.rtl
  const start = rtl ? 'right' : 'left'
  const logo = usableLogo(logoIn)
  const title = clean(model.title, 160)
  const doc = new PDFDocument({
    size: 'A4',
    margin: M,
    bufferPages: true,
    displayTitle: true,
    lang: model.lang === 'en' ? 'en-US' : model.lang,
    pdfVersion: '1.7',
    info: { Title: title, Author: clean(model.businessName, 120) || 'Confirmation', Creator: 'Confirmation' },
  })
  const chunks: Buffer[] = []
  let size = 0
  let tooBig = false
  doc.on('data', (c: Buffer) => {
    size += c.length
    if (size > PDF_MAX_BYTES) tooBig = true
    else chunks.push(c)
  })
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => (tooBig ? reject(new Error('The PDF is too large.')) : resolve(Buffer.concat(chunks))))
    doc.on('error', reject)
  })

  let y = M
  const ensure = (h: number) => {
    if (y + h > H - M - FOOT) {
      doc.addPage()
      y = M
    }
  }

  // Header: logo, business name and contact lines.
  const textW = logo ? CW - 64 : CW
  const textX = logo && !rtl ? M + 64 : M
  if (logo) {
    try {
      doc.image(logo.bytes, rtl ? W - M - 48 : M, y, { fit: [48, 48] })
    } catch (err) {
      console.error('[confirmation-pdf] logo skipped:', err instanceof Error ? err.message : String(err))
    }
  }
  const name = clean(model.businessName, 120)
  let hy = y
  if (name) {
    line(doc, name, textX, hy, { size: 14, bold: true, color: BRAND, width: textW, align: start })
    hy += 20
  }
  for (const l of model.businessLines.map((x) => clean(x, 160)).filter(Boolean).slice(0, 4)) {
    line(doc, l, textX, hy, { size: 8.5, color: MUTED, width: textW, align: start })
    hy += 12
  }
  y = Math.max(hy, y + (logo ? 52 : 0)) + 8
  doc.moveTo(M, y).lineTo(W - M, y).lineWidth(0.8).strokeColor(RULE).stroke()
  y += 14

  // Title and the business's own message.
  y = paragraph(doc, title, M, y, CW, { size: 17, bold: true, color: INK, leading: 1.25, align: start }) + 4
  if (model.message) {
    const msg = clean(model.message, 500)
    y = paragraph(doc, msg, M, y, CW, { size: 10.5, color: '#374151', align: start }) + 6
  }
  y += 6

  // Reference and time.
  if (model.reference || model.when) {
    const boxH = 40
    ensure(boxH + 8)
    doc.roundedRect(M, y, CW, boxH, 6).fillColor(SOFT).fill()
    const half = CW / 2
    const cell = (label: string, value: string, x: number, bold: boolean) => {
      line(doc, clean(label, 60), x + 10, y + 7, { size: 8.5, color: MUTED, width: half - 20, align: start })
      line(doc, clean(value, 80), x + 10, y + 21, { size: 11, bold, color: INK, width: half - 20, align: start, shrinkTo: 8 })
    }
    const slots = [rtl ? M + half : M, rtl ? M : M + half]
    let s = 0
    if (model.reference) cell(model.referenceLabel, model.reference, slots[s++], true)
    if (model.when) cell(model.whenLabel, model.when, slots[s++], false)
    y += boxH + 16
  }

  // The answers asked once: label, then value, one pair a row.
  const summary = model.summary.slice(0, MAX_SUMMARY)
  if (summary.length) {
    ensure(40)
    line(doc, clean(model.detailsTitle, 80), M, y, { size: 12, bold: true, color: INK, width: CW, align: start })
    y += 20
    const labelW = CW * 0.36
    const gap = 12
    const valueW = CW - labelW - gap
    const labelX = rtl ? W - M - labelW : M
    const valueX = rtl ? M : M + labelW + gap
    for (const row of summary) {
      checkTime()
      const value = clean(row.value, 1500)
      const lines = Math.max(1, Math.ceil((value.length * 5.6) / valueW))
      const h = Math.max(16, lines * 14 + 4)
      ensure(h)
      line(doc, clean(row.label, 120), labelX, y, { size: 9.5, color: MUTED, width: labelW, align: start })
      const end = paragraph(doc, value, valueX, y, valueW, { size: 10.5, color: INK, align: start })
      y = Math.max(end, y + 14) + 6
      doc.moveTo(M, y - 3).lineTo(W - M, y - 3).lineWidth(0.4).strokeColor('#e5e7eb').stroke()
    }
    y += 10
  }

  // The people, as a table whose heading repeats on every page.
  if (model.people) {
    const { headers, rows } = model.people
    const shownRows = rows.slice(0, MAX_PEOPLE)
    const cols = headers.length
    // "#" and the last "received" column are narrow; the rest share what is left.
    const fr: number[] = headers.map((_, c) => (c === 0 ? 0.05 : c === cols - 1 ? 0.14 : 0))
    const left = 1 - fr.reduce((a, b) => a + b, 0)
    const middle = Math.max(1, cols - 2)
    const widths = fr.map((f, c) => (f > 0 ? f : left / middle) * CW)
    const order = headers.map((_, c) => c)
    if (rtl) order.reverse()
    const xs: number[] = []
    let cx = M
    for (const c of order) {
      xs[c] = cx
      cx += widths[c]
    }
    const heading = () => {
      doc.rect(M, y, CW, 20).fillColor(SOFT).fill()
      for (let c = 0; c < cols; c++) line(doc, clean(headers[c], 60), xs[c] + 5, y + 6, { size: 8.5, bold: true, color: INK, width: widths[c] - 10, align: start, shrinkTo: 6.5 })
      y += 22
    }
    ensure(70)
    line(doc, clean(model.peopleTitle, 80), M, y, { size: 12, bold: true, color: INK, width: CW, align: start })
    y += 20
    heading()
    for (const r of shownRows) {
      checkTime()
      if (y + 20 > H - M - FOOT) {
        doc.addPage()
        y = M
        heading()
      }
      for (let c = 0; c < cols; c++) line(doc, clean(r[c] ?? '', 200), xs[c] + 5, y + 4, { size: 9, color: INK, width: widths[c] - 10, align: start })
      y += 18
      doc.moveTo(M, y - 2).lineTo(W - M, y - 2).lineWidth(0.4).strokeColor('#e5e7eb').stroke()
    }
  }

  // Footer on every page: the reference and "n / N".
  const range = doc.bufferedPageRange()
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p)
    doc.page.margins.bottom = 0 // writing in the margin must not add a page
    doc.moveTo(M, H - 32).lineTo(W - M, H - 32).lineWidth(0.5).strokeColor(RULE).stroke()
    if (model.reference) line(doc, clean(model.reference, 40), M, H - 24, { size: 8, color: MUTED, width: CW, align: start })
    line(doc, `${p + 1} / ${range.count}`, M, H - 24, { size: 8, color: MUTED, width: CW, align: rtl ? 'left' : 'right' })
  }
  checkTime()
  doc.end()

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLong()), Math.max(0, deadline - Date.now()))
  })
  try {
    return await Promise.race([finished, timeout])
  } finally {
    clearTimeout(timer)
  }
}

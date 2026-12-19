/**
 * WhatsApp confirmations after a public form is sent: one to the person
 * who filled it (listing everyone they added), and one to each person on
 * their own number. Both optional, both an approved template — these
 * numbers have never written to the business, so plain text would never
 * arrive (see staff-alert.ts on the 24-hour rule).
 *
 * The form is public, so whoever fills it chooses the numbers. What keeps
 * that from becoming a way to message strangers at the business's cost:
 * only the business's own approved template goes out (never the
 * stranger's words as the message), at most one message per number per
 * submission, the people-per-submission cap, the route's per-address
 * limit, and a per-form ceiling here. Never throws: the rows are saved.
 */

import { prisma } from '@/lib/db'
import { sendStaffAlert } from '@/lib/whatsapp/staff-alert'
import { COUNTRY_CODES, DEFAULT_COUNTRY_ISO, splitE164 } from '@/lib/country-codes'
import { uploadMediaToMeta } from '@/lib/whatsapp/meta-api'
import { confirmParams, confirmTemplate, stripLinks, whatsappNumber, type FormConfirm } from './form-group'
import { buildConfirmationPdf, PDF_MAX_BYTES, PDF_TIMEOUT_MS, type PdfLogo } from './confirmation-pdf'
import { langFor, loadLogo, pdfModelFor, type SavedRow } from './confirmation-server'
import type { PublicForm } from './public-form-server'

/** Past these the rows are still saved; only the messages stop.
 *  Per form: 20 in 10 minutes. Per address that sent the form: 5 an hour.
 *  Per number: one a day, whichever form or person asks for it. */
const PER_FORM = { limit: 20, windowMs: 10 * 60_000 }
const PER_SENDER = { limit: 5, windowMs: 60 * 60_000 }
const PER_NUMBER_MS = 24 * 60 * 60_000
// Counted here, not through lib/rate-limit, for the reason record-events.ts gives.
const recent = new Map<string, number[]>()
const lastToNumber = new Map<string, number>()

function room(key: string, limit: { limit: number; windowMs: number }, now: number): number {
  const list = (recent.get(key) ?? []).filter((t) => now - t < limit.windowMs)
  recent.set(key, list)
  return Math.max(0, limit.limit - list.length)
}

function spend(key: string, n: number, now: number) {
  const list = recent.get(key) ?? []
  for (let i = 0; i < n; i++) list.push(now)
  recent.set(key, list)
}

/** Which of these numbers may be sent to now; counts what it allows. */
function allowed(tableId: string, sender: string, numbers: string[]): Set<string> {
  const now = Date.now()
  if (lastToNumber.size > 50_000) for (const [k, t] of lastToNumber) if (now - t > PER_NUMBER_MS) lastToNumber.delete(k)
  const fresh = numbers.filter((n) => now - (lastToNumber.get(`${tableId}:${n}`) ?? 0) > PER_NUMBER_MS)
  const n = Math.min(fresh.length, room(`form:${tableId}`, PER_FORM, now), room(`sender:${sender}`, PER_SENDER, now))
  const ok = fresh.slice(0, n)
  spend(`form:${tableId}`, ok.length, now)
  spend(`sender:${sender}`, ok.length, now)
  for (const to of ok) lastToNumber.set(`${tableId}:${to}`, now)
  return new Set(ok)
}

/** The business's country dial code ("+91"), from its owner's number. */
export async function businessDial(accountId: string): Promise<string> {
  const fallback = COUNTRY_CODES.find((c) => c.iso === DEFAULT_COUNTRY_ISO)?.dial ?? '+91'
  try {
    const account = await prisma.account.findUnique({ where: { id: accountId }, select: { owner_user_id: true } })
    const owner = account ? await prisma.profile.findUnique({ where: { user_id: account.owner_user_id }, select: { phone: true } }) : null
    const digits = (owner?.phone ?? '').replace(/\D/g, '')
    const iso = digits ? splitE164(`+${digits}`)?.iso : undefined
    return COUNTRY_CODES.find((c) => c.iso === iso)?.dial ?? fallback
  } catch {
    return fallback
  }
}

/** The file name the recipient sees: letters, digits, dot, dash, underscore only. */
export function pdfFileName(reference: string): string {
  const ref = reference.replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+/, '').slice(0, 40)
  return ref ? `Confirmation-${ref}.pdf` : 'Confirmation.pdf'
}

/** What the confirmation PDF is made from: the saved rows, in the order they were sent. */
export interface ConfirmPdfSource {
  form: PublicForm
  saved: SavedRow[]
  /** The stored reference (not the shown one). */
  publicRef: string
}

export interface ConfirmRow {
  data: Record<string, unknown>
}

/** True when the error says the message never left: template missing, not
 *  approved, stored incomplete, or Meta refused the request with its own error
 *  code. A timeout or an unreadable reply may mean Meta already has it. */
export function refusedBeforeSending(error: string): boolean {
  return /not approved|stored incomplete|\(code \d+|Meta API error: 4\d\d/i.test(error)
}

export async function sendFormConfirmations(args: {
  accountId: string
  tableId: string
  business: string
  reference: string
  rows: ConfirmRow[]
  /** The per-person question that names each person. */
  nameKey: string | null
  /** A contact from a signed personal link: their number is the submitter's. */
  contactPhone: string | null
  submitter: FormConfirm | null
  person: FormConfirm | null
  /** The address the form came from, for the per-sender limit. */
  sender: string
  /** Questions never sent in a message (ID numbers, bank details). */
  sensitive: ReadonlySet<string>
  /** The form language the submitter used (a form-i18n code), null = the form's main one. */
  lang?: string | null
  /** The form's main language code, for the usual template when the reader's own one cannot be sent. */
  mainLang?: string | null
  /** The business's translations in that language (live copy, never stale ones). */
  copy?: Readonly<Record<string, string>>
  /** When given, a template with a document header gets the confirmation PDF as that header. */
  pdf?: ConfirmPdfSource
}): Promise<void> {
  try {
    if (args.rows.length === 0 || (!args.submitter && !args.person)) return
    const dial = await businessDial(args.accountId)
    const names = args.rows.map((r) => String(r.data[args.nameKey ?? ''] ?? '').trim()).filter(Boolean)
    // rowIndex: the one row a person's PDF holds; null = every row (the submitter's).
    const sends: Array<{ to: string; spec: FormConfirm; params: string[]; rowIndex: number | null }> = []
    const used = new Set<string>()

    if (args.submitter) {
      const s = args.submitter
      const to = args.contactPhone
        ? whatsappNumber(`+${args.contactPhone.replace(/\D/g, '')}`, dial)
        : s.phone_key ? whatsappNumber(args.rows[0].data[s.phone_key], dial) : null
      if (to) {
        used.add(to)
        sends.push({ to, spec: s, rowIndex: null, params: confirmParams(s, { data: args.rows[0].data, names, count: args.rows.length, reference: args.reference, business: args.business, sensitive: args.sensitive, copy: args.copy }) })
      }
    }
    if (args.person && args.person.phone_key) {
      const p = args.person
      for (const [rowIndex, row] of args.rows.entries()) {
        const to = whatsappNumber(row.data[p.phone_key], dial)
        // One message per number: the person who filled the form already has theirs.
        if (!to || used.has(to)) continue
        used.add(to)
        const personName = String(row.data[args.nameKey ?? ''] ?? '').trim()
        sends.push({ to, spec: p, rowIndex, params: confirmParams(p, { data: row.data, names, count: args.rows.length, reference: args.reference, business: args.business, personName, sensitive: args.sensitive, copy: args.copy }) })
      }
    }

    const ok = allowed(args.tableId, args.sender, sends.map((s) => s.to))
    if (ok.size < sends.length) console.warn(`[form-confirm] ${args.tableId}: ${sends.length - ok.size} confirmation(s) held back by the limits — rows saved`)
    // The business's logo is read once, and only if a PDF is needed.
    let logo: Promise<PdfLogo | null> | null = null
    for (const s of sends.filter((x) => ok.has(x.to))) {
      const wanted = confirmTemplate(s.spec, args.lang)
      // The PDF is built at most once for this recipient, however many templates
      // are tried; it is uploaded once per business number it goes out from,
      // because a media id only works on the number it was uploaded to.
      let pdfBytes: Promise<Buffer> | null = null
      const uploads = new Map<string, Promise<{ mediaId: string; filename: string }>>()
      const documentHeader = args.pdf
        ? (cred: { phoneNumberId: string; accessToken: string }) => {
            let up = uploads.get(cred.phoneNumberId)
            if (!up) {
              pdfBytes ??= confirmationPdfBytes(args.pdf!, args, s.rowIndex, (logo ??= loadLogo(args.pdf!.form).catch(() => null)))
              up = uploadConfirmation(pdfBytes, args.reference, cred)
              uploads.set(cred.phoneNumberId, up)
            }
            return up
          }
        : undefined
      const attempt = (template: string, language: string | null | undefined) =>
        sendStaffAlert({ accountId: args.accountId, numbers: [s.to], template, templateParams: s.params, text: '', label: 'form-confirm', language, documentHeader })
      let failed: Array<{ to: string; error: string }>
      // sendStaffAlert catches every per-number send, so a throw means it
      // stopped before anything went to Meta.
      let threw = false
      try {
        failed = (await attempt(wanted, args.lang)).failed
      } catch (err) {
        threw = true
        failed = [{ to: s.to, error: err instanceof Error ? err.message : String(err) }]
      }
      // The reader's own template is not approved, not complete, or Meta refused
      // it outright: send the usual one once. A timeout or an odd reply may mean
      // Meta already has the first message, so never a second one then.
      if (failed.length && wanted !== s.spec.template && (threw || failed.every((f) => refusedBeforeSending(f.error)))) {
        console.warn('[form-confirm] language template not delivered, using the usual one:', failed.map((f) => f.error).join('; '))
        try {
          failed = (await attempt(s.spec.template, args.mainLang)).failed
        } catch (err) {
          failed = [{ to: s.to, error: err instanceof Error ? err.message : String(err) }]
        }
      }
      if (failed.length) console.warn('[form-confirm] not delivered:', failed.map((f) => f.error).join('; '))
    }
  } catch (err) {
    console.error('[form-confirm] failed:', err instanceof Error ? err.message : err)
  }
}

/**
 * The confirmation PDF for one recipient, uploaded to the sending number.
 * Masked, because the number was typed into a public form and nobody has
 * shown it is theirs: ID numbers and bank details are left out, phones,
 * emails, addresses and birth dates are masked. The submitter's PDF holds
 * every row; a person's holds only their own. Links and bare domains typed
 * into answers are taken out: the business's name and logo on a stranger's
 * link, sent to any number, would be a phishing kit. Throws, with a plain
 * reason, when it cannot be made — the template cannot go out without it.
 */
async function confirmationPdfBytes(
  pdf: ConfirmPdfSource,
  args: { lang?: string | null },
  rowIndex: number | null,
  logo: Promise<PdfLogo | null>,
): Promise<Buffer> {
  try {
    const picked = rowIndex === null ? pdf.saved : pdf.saved.slice(rowIndex, rowIndex + 1)
    if (picked.length === 0) throw new Error('no saved rows')
    const rows = picked.map((r) => ({ ...r, data: withoutLinks(r.data) }))
    const model = await pdfModelFor(pdf.form, rows, pdf.publicRef, langFor(pdf.form, args.lang), true)
    const bytes = await buildConfirmationPdf(model, await logo, { timeoutMs: PDF_TIMEOUT_MS })
    if (bytes.length > PDF_MAX_BYTES) throw new Error('the PDF is too large')
    return bytes
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.warn('[form-confirm] confirmation PDF not made, message skipped:', reason)
    throw new Error(`Confirmation PDF not attached: ${reason}`)
  }
}

/** Every text answer (and every text in a list answer) without links. */
function withoutLinks(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') out[k] = stripLinks(v)
    else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === 'string' ? stripLinks(x) : x)).filter((x) => x !== '')
    else out[k] = v
  }
  return out
}

/** The built PDF, uploaded to one business number. */
async function uploadConfirmation(
  bytesP: Promise<Buffer>,
  reference: string,
  cred: { phoneNumberId: string; accessToken: string },
): Promise<{ mediaId: string; filename: string }> {
  const bytes = await bytesP
  try {
    const filename = pdfFileName(reference)
    const mediaId = await uploadMediaToMeta({ ...cred, fileBuffer: bytes, mimeType: 'application/pdf', filename })
    if (!mediaId) throw new Error('Meta gave no media id')
    return { mediaId, filename }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.warn('[form-confirm] confirmation PDF not uploaded, message skipped:', reason)
    throw new Error(`Confirmation PDF not attached: ${reason}`)
  }
}

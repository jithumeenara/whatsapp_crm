/**
 * The "new record" alert email — subject, HTML and plain text, built from
 * a row and its table. Pure: no database, no clock, no environment; the
 * caller (record-events.ts) looks those up and passes them in.
 *
 * The HTML is written for email clients, not browsers: one table-based
 * column at most 600px wide, inline styles only, no web fonts, no images,
 * no CSS or script from anywhere. Colours are plain and high-contrast so
 * a client that inverts them for dark mode still leaves it readable.
 *
 * Every value from the row, the table, the business profile or the
 * contact is HTML-escaped. A link is only made from a value that is a
 * real email address, phone number or http(s) address — never a
 * `javascript:` or `data:` one — and never from a masked field. The
 * masking rules are record-alert.ts's: an email travels further than the
 * Data Store, so identity numbers and secrets still go out as ••••1234.
 */

import { isSensitiveField, maskValue } from './record-alert'

export interface AlertEmailField {
  field_key: string
  label: string
  field_type: string
}

export interface RecordAlertEmailInput {
  /** Company display name, else the account name; may be empty. */
  businessName: string | null | undefined
  tableName: string
  fields: ReadonlyArray<AlertEmailField>
  data: Record<string, unknown>
  /** Human label of where the row came from ("Web form"). */
  sourceLabel: string
  /** Already formatted in the business's time zone by the caller. */
  arrivedAt: string
  contact?: { name: string | null; phone: string | null } | null
  /** Extra line from the writer, e.g. "3 people in this submission". */
  note?: string | null
  /** Full link to the record in the CRM; null when no app URL is set. */
  recordUrl: string | null
  /** Same for the table (where the alert settings live). */
  tableUrl: string | null
}

export interface RecordAlertEmail {
  subject: string
  html: string
  text: string
}

/** Fields shown in one email; the rest are counted with a link. */
export const MAX_EMAIL_FIELDS = 40
/** Characters of one value; longer ones are cut with an ellipsis. */
export const MAX_VALUE_LENGTH = 1000

const NEVER_SHOWN = new Set(['section_header', 'html_block'])
const FILE_TYPES = new Set(['file', 'image'])
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/
const PHONE = /^\+?[\d\s().-]{7,20}$/
const NOT_PHONE_TYPES = new Set(['number', 'currency', 'date', 'datetime', 'time', 'rating'])

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** One line, no control characters — for the subject and labels. */
function oneLine(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.map((v) => asText(v)).filter(Boolean).join(', ')
  if (typeof value === 'object') return ''
  return String(value).trim()
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (Array.isArray(value)) return value.some(hasValue)
  if (typeof value === 'object') return Object.keys(value as object).length > 0
  return String(value).trim() !== ''
}

/** Only http(s) addresses become links. */
export function safeHttpUrl(text: string): string | null {
  const t = text.trim()
  if (!/^https?:\/\//i.test(t) || /\s/.test(t)) return null
  try {
    const u = new URL(t)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

type Link = { href: string; kind: 'email' | 'phone' | 'url' }

function linkFor(field: AlertEmailField, text: string): Link | null {
  const t = text.trim()
  if (t.length > 300) return null
  if (EMAIL.test(t)) return { href: `mailto:${t}`, kind: 'email' }
  const digits = t.replace(/\D/g, '')
  // A number field (an amount, a pincode) is never a phone number, and a
  // short bare number elsewhere is not treated as one either.
  const phoneLike =
    !NOT_PHONE_TYPES.has(field.field_type) &&
    PHONE.test(t) &&
    digits.length >= 7 &&
    digits.length <= 15 &&
    (field.field_type === 'phone' || t.startsWith('+') || digits.length >= 10)
  if (phoneLike) return { href: `tel:${t.startsWith('+') ? '+' : ''}${digits}`, kind: 'phone' }
  const url = safeHttpUrl(t)
  if (url) return { href: url, kind: 'url' }
  return null
}

export interface AlertEmailRow {
  label: string
  /** Display text (already cut, masked); "—" when empty. */
  value: string
  empty: boolean
  link: Link | null
}

/** Every field of the row, in the table's order, ready to show. */
export function emailRows(
  fields: ReadonlyArray<AlertEmailField>,
  data: Record<string, unknown>,
): { rows: AlertEmailRow[]; hidden: number } {
  const shown = fields.filter((f) => !NEVER_SHOWN.has(f.field_type))
  const rows: AlertEmailRow[] = []
  for (const field of shown.slice(0, MAX_EMAIL_FIELDS)) {
    const label = cut(oneLine(field.label) || field.field_key, 80)
    const raw = data?.[field.field_key]
    const text = asText(raw)
    if (FILE_TYPES.has(field.field_type)) {
      const value = hasValue(raw) ? 'File attached — open the record to view it' : '—'
      rows.push({ label, value, empty: value === '—', link: null })
      continue
    }
    if (!text) {
      const value = hasValue(raw) ? 'See the record in the CRM' : '—'
      rows.push({ label, value, empty: value === '—', link: null })
      continue
    }
    if (isSensitiveField(field)) {
      rows.push({ label, value: maskValue(text), empty: false, link: null })
      continue
    }
    rows.push({ label, value: cut(text, MAX_VALUE_LENGTH), empty: false, link: linkFor(field, text) })
  }
  return { rows, hidden: Math.max(0, shown.length - MAX_EMAIL_FIELDS) }
}

const NAME_KEY = /(^|[\s_-])(full[\s_-]*)?name($|[\s_-])|student|patient|customer|applicant|candidate/i

/** A name, else a phone, to make the subject specific. */
function keyValue(fields: ReadonlyArray<AlertEmailField>, data: Record<string, unknown>): string | null {
  const usable = fields.filter(
    (f) => !NEVER_SHOWN.has(f.field_type) && !FILE_TYPES.has(f.field_type) && !isSensitiveField(f),
  )
  const pick = (f: AlertEmailField | undefined) => {
    if (!f) return null
    const v = oneLine(asText(data?.[f.field_key]))
    return v ? cut(v, 50) : null
  }
  const named = usable.filter(
    (f) => f.field_type === 'text' && NAME_KEY.test(`${f.label} ${f.field_key.replace(/[_-]+/g, ' ')}`),
  )
  for (const f of named) {
    const v = pick(f)
    if (v) return v
  }
  for (const f of usable.filter((f) => f.field_type === 'phone')) {
    const v = pick(f)
    if (v) return v
  }
  return null
}

const C = {
  page: '#f4f5f7',
  card: '#ffffff',
  border: '#e3e6ea',
  text: '#1f2933',
  muted: '#5f6b7a',
  faint: '#8a94a3',
  accent: '#0f766e',
  accentText: '#ffffff',
  rowAlt: '#f8f9fb',
}
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans','Noto Sans Malayalam',Arial,sans-serif"

function valueHtml(row: AlertEmailRow): string {
  if (row.empty) return `<span style="color:${C.faint}">—</span>`
  const body = escapeHtml(row.value).replace(/\r?\n/g, '<br>')
  if (!row.link) return body
  return `<a href="${escapeHtml(row.link.href)}" style="color:${C.accent};text-decoration:underline;word-break:break-all">${body}</a>`
}

export function buildRecordAlertEmail(input: RecordAlertEmailInput): RecordAlertEmail {
  const table = cut(oneLine(input.tableName) || 'Data Store', 120)
  const business = cut(oneLine(input.businessName ?? ''), 120)
  const source = oneLine(input.sourceLabel) || '—'
  const arrived = oneLine(input.arrivedAt) || '—'
  const note = input.note ? cut(oneLine(input.note), 300) : ''
  const contactName = input.contact ? oneLine(input.contact.name ?? '') || 'Customer' : ''
  const contactPhone = input.contact ? oneLine(input.contact.phone ?? '') : ''
  const { rows, hidden } = emailRows(input.fields, input.data)
  const key = keyValue(input.fields, input.data)
  const recordUrl = input.recordUrl ? safeHttpUrl(input.recordUrl) : null
  const tableUrl = input.tableUrl ? safeHttpUrl(input.tableUrl) : null

  const subject = cut(oneLine(`New record: ${table}${key ? ` — ${key}` : ''}`), 150)

  // ── Plain text ──────────────────────────────────────────────────────
  const textLines: string[] = []
  if (business) textLines.push(business, '')
  textLines.push(`New record: ${table}`, '')
  if (note) textLines.push(note, '')
  textLines.push(`Received: ${arrived}`, `Came in via: ${source}`)
  if (input.contact) textLines.push(`Customer: ${[contactName, contactPhone].filter(Boolean).join(' · ')}`)
  textLines.push('', 'Details', '-------')
  if (rows.length === 0) textLines.push('This table has no fields.')
  for (const r of rows) textLines.push(`${r.label}: ${r.value.replace(/\r?\n/g, '\n  ')}`)
  if (hidden > 0) textLines.push(`…and ${hidden} more field${hidden === 1 ? '' : 's'} — open the record to see them.`)
  textLines.push('')
  if (recordUrl) textLines.push(`Open in CRM: ${recordUrl}`, '')
  textLines.push(
    'Sensitive fields (ID numbers, bank details, passwords) are masked in this email.',
    `You received this because you are on the new-record alert list for "${table}"${business ? ` at ${business}` : ''}.`,
    `To change who is told, open the table in the Data Store and choose Alerts${tableUrl ? `: ${tableUrl}` : '.'}`,
  )
  const text = textLines.join('\n')

  // ── HTML ────────────────────────────────────────────────────────────
  const metaRow = (label: string, valueHtmlStr: string) =>
    `<tr><td style="padding:2px 12px 2px 0;color:${C.muted};font-size:13px;white-space:nowrap;vertical-align:top">${escapeHtml(label)}</td>` +
    `<td style="padding:2px 0;color:${C.text};font-size:13px;vertical-align:top">${valueHtmlStr}</td></tr>`

  const meta = [
    metaRow('Received', escapeHtml(arrived)),
    metaRow('Came in via', escapeHtml(source)),
    ...(input.contact
      ? [
          metaRow(
            'Customer',
            escapeHtml(contactName) +
              (contactPhone
                ? ` · ${PHONE.test(contactPhone) ? `<a href="tel:${escapeHtml(`${contactPhone.startsWith('+') ? '+' : ''}${contactPhone.replace(/\D/g, '')}`)}" style="color:${C.accent}">${escapeHtml(contactPhone)}</a>` : escapeHtml(contactPhone)}`
                : ''),
          ),
        ]
      : []),
  ].join('')

  const fieldRows =
    rows.length === 0
      ? `<tr><td colspan="2" style="padding:12px 16px;color:${C.muted};font-size:14px">This table has no fields.</td></tr>`
      : rows
          .map(
            (r, i) =>
              `<tr style="background:${i % 2 ? C.rowAlt : C.card}">` +
              `<td valign="top" width="38%" style="padding:10px 12px 10px 16px;border-top:1px solid ${C.border};color:${C.muted};font-size:13px;line-height:1.45;word-break:break-word">${escapeHtml(r.label)}</td>` +
              `<td valign="top" style="padding:10px 16px 10px 12px;border-top:1px solid ${C.border};color:${C.text};font-size:14px;line-height:1.5;word-break:break-word;overflow-wrap:anywhere">${valueHtml(r)}</td>` +
              `</tr>`,
          )
          .join('')

  const more =
    hidden > 0
      ? `<p style="margin:12px 0 0;color:${C.muted};font-size:13px">…and ${hidden} more field${hidden === 1 ? '' : 's'}${recordUrl ? ` — <a href="${escapeHtml(recordUrl)}" style="color:${C.accent}">open the record</a> to see them` : ' — open the record in the CRM to see them'}.</p>`
      : ''

  const button = recordUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 4px"><tr>` +
      `<td bgcolor="${C.accent}" style="border-radius:6px;background:${C.accent}">` +
      `<a href="${escapeHtml(recordUrl)}" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:600;color:${C.accentText};text-decoration:none;border-radius:6px">Open in CRM</a>` +
      `</td></tr></table>`
    : `<p style="margin:24px 0 4px;color:${C.muted};font-size:13px">Open the Data Store in your CRM to see the full record.</p>`

  const settings = tableUrl
    ? `<a href="${escapeHtml(tableUrl)}" style="color:${C.muted};text-decoration:underline">open the table in the Data Store</a> and choose Alerts`
    : 'open the table in the Data Store and choose Alerts'

  const preheader = cut(
    [note, key, `via ${source}`].filter(Boolean).join(' · '),
    140,
  )

  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">` +
    `<title>${escapeHtml(subject)}</title></head>` +
    `<body style="margin:0;padding:0;background:${C.page};font-family:${FONT};color:${C.text}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%">` +
    // Header
    `<tr><td style="padding:0 4px 12px;font-family:${FONT};font-size:13px;color:${C.muted}">` +
    `${business ? `<strong style="color:${C.text}">${escapeHtml(business)}</strong> · ` : ''}${escapeHtml(table)}</td></tr>` +
    // Card
    `<tr><td bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.border};border-radius:8px;padding:24px;font-family:${FONT}">` +
    `<div style="display:inline-block;padding:3px 10px;border-radius:999px;background:#e6f4f1;color:${C.accent};font-size:12px;font-weight:600">New record</div>` +
    `<h1 style="margin:12px 0 4px;font-size:20px;line-height:1.3;font-weight:600;color:${C.text};word-break:break-word">New record: ${escapeHtml(table)}</h1>` +
    (note ? `<p style="margin:0 0 8px;font-size:14px;color:${C.text}">${escapeHtml(note)}</p>` : '') +
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 20px">${meta}</table>` +
    `<h2 style="margin:0 0 8px;font-size:15px;font-weight:600;color:${C.text}">Details</h2>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${C.border};border-top:0;border-radius:6px;border-collapse:separate;table-layout:fixed">${fieldRows}` +
    `<tr><td colspan="2" style="border-top:1px solid ${C.border};font-size:0;line-height:0">&nbsp;</td></tr></table>` +
    more +
    button +
    `</td></tr>` +
    // Footer
    `<tr><td style="padding:16px 4px 0;font-family:${FONT};font-size:12px;line-height:1.5;color:${C.faint}">` +
    `Sensitive fields (ID numbers, bank details, passwords) are masked in this email.<br>` +
    `You received this because you are on the new-record alert list for “${escapeHtml(table)}”${business ? ` at ${escapeHtml(business)}` : ''}. ` +
    `To change who is told, ${settings}.` +
    `</td></tr>` +
    `</table></td></tr></table></body></html>`

  return { subject, html, text }
}

import { describe, it, expect } from 'vitest'
import { buildRecordAlertEmail, emailRows, safeHttpUrl, MAX_EMAIL_FIELDS, type AlertEmailField } from './record-alert-email'

const f = (field_key: string, label: string, field_type = 'text'): AlertEmailField => ({ field_key, label, field_type })

const FIELDS: AlertEmailField[] = [
  f('full_name', 'Full name'),
  f('phone', 'Phone', 'phone'),
  f('email', 'Email', 'email'),
  f('website', 'Website', 'url'),
  f('bad_link', 'Profile link', 'url'),
  f('notes', 'Notes', 'textarea'),
  f('place', 'സ്ഥലം'),
  f('course', 'Course', 'select'),
  f('remarks', 'Remarks'),
  f('aadhaar_no', 'Aadhaar number'),
  f('photo', 'Photo', 'image'),
  f('agree', 'Agrees to terms', 'checkbox'),
  f('heading', 'Section', 'section_header'),
  f('<b>x</b>', '<img src=x onerror=alert(1)>'),
]

const LONG = 'A'.repeat(5000)

const DATA: Record<string, unknown> = {
  full_name: 'Anu <script>alert("x")</script>',
  phone: '+91 98765 43210',
  email: 'anu@example.com',
  website: 'https://example.com/a?b=1&c=2',
  bad_link: 'javascript:alert(1)',
  notes: LONG,
  place: 'തിരുവനന്തപുരം',
  course: ['PSC', 'Bank'],
  remarks: '',
  aadhaar_no: '1234 5678 9012',
  photo: { url: 'https://files.example.com/p.jpg' },
  agree: true,
  '<b>x</b>': '"quoted" & <tag>',
}

function build(overrides: Partial<Parameters<typeof buildRecordAlertEmail>[0]> = {}) {
  return buildRecordAlertEmail({
    businessName: 'Sunrise <Academy>',
    tableName: 'Admissions',
    fields: FIELDS,
    data: DATA,
    sourceLabel: 'Web form',
    arrivedAt: '29 November 2026, 3:05 pm (Asia/Kolkata)',
    contact: { name: 'Anu', phone: '+919876543210' },
    note: null,
    recordUrl: 'https://crm.example.com/data/t1?r=r1',
    tableUrl: 'https://crm.example.com/data/t1',
    ...overrides,
  })
}

describe('buildRecordAlertEmail', () => {
  it('lists every field in table order, empty ones as "—" (the old email sent only the first six filled-in ones)', () => {
    const { html, text } = build()
    const labels = ['Full name', 'Phone', 'Email', 'Website', 'Profile link', 'Notes', 'സ്ഥലം', 'Course', 'Remarks', 'Aadhaar number', 'Photo', 'Agrees to terms']
    let last = -1
    for (const label of labels) {
      expect(text).toContain(`${label}:`)
      const at = html.indexOf(`>${label}</td>`)
      expect(at, label).toBeGreaterThan(last)
      last = at
    }
    expect(text).toContain('Remarks: —')
    expect(text).toContain('Course: PSC, Bank')
    expect(text).toContain('Agrees to terms: Yes')
    expect(text).toContain('സ്ഥലം: തിരുവനന്തപുരം')
    expect(html).toContain('തിരുവനന്തപുരം')
    // Layout fields are not data.
    expect(text).not.toContain('Section:')
  })

  it('escapes every value, label and name — no user HTML reaches the email', () => {
    const { html, subject } = build()
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<tag>')
    expect(html).not.toContain('<Academy>')
    expect(html).toContain('Anu &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&quot;quoted&quot; &amp; &lt;tag&gt;')
    expect(html).toContain('Sunrise &lt;Academy&gt;')
    // Subject is one plain line, specific to the row.
    expect(subject).toBe('New record: Admissions — Anu <script>alert("x")</script>')
    expect(subject).not.toMatch(/[\r\n]/)
  })

  it('links only real emails, phones and http(s) addresses, never javascript: or masked values', () => {
    const { html } = build()
    expect(html).toContain('href="mailto:anu@example.com"')
    expect(html).toContain('href="tel:+919876543210"')
    expect(html).toContain('href="https://example.com/a?b=1&amp;c=2"')
    expect(html).not.toMatch(/href="javascript:/i)
    expect(html).toContain('javascript:alert(1)') // shown as text only
    expect(html).not.toContain('1234 5678 9012')
    expect(html).toContain('••••9012')
    // The file is mentioned, its address is not sent.
    expect(html).not.toContain('files.example.com')
  })

  it('cuts very long values', () => {
    const { text, html } = build()
    expect(text).not.toContain(LONG)
    expect(html).not.toContain(LONG)
    expect(text).toContain('…')
  })

  it('has the header, meta, button and footer sections', () => {
    const { html, text } = build({ note: '3 people in this submission' })
    expect(html).toContain('New record: Admissions</h1>')
    expect(html).toContain('29 November 2026, 3:05 pm (Asia/Kolkata)')
    expect(html).toContain('Web form')
    expect(html).toContain('href="https://crm.example.com/data/t1?r=r1"')
    expect(html).toContain('Open in CRM')
    expect(html).toContain('3 people in this submission')
    expect(html).toContain('max-width:600px')
    expect(html).not.toMatch(/<style|<script|<link/i)
    expect(text).toContain('Open in CRM: https://crm.example.com/data/t1?r=r1')
    expect(text).toContain('Received: 29 November 2026, 3:05 pm (Asia/Kolkata)')
    expect(text).toContain('Came in via: Web form')
    expect(text).toContain('Customer: Anu · +919876543210')
    expect(text).toContain('alert list for "Admissions" at Sunrise <Academy>')
    expect(text).toContain('https://crm.example.com/data/t1')
  })

  it('works with no app URL, no business name, no contact and an empty row', () => {
    const { html, text, subject } = build({ recordUrl: null, tableUrl: null, businessName: '', contact: null, data: {} })
    expect(subject).toBe('New record: Admissions')
    expect(html).not.toContain('Open in CRM</a>')
    expect(text).not.toContain('Customer:')
    expect(text).toContain('Full name: —')
  })

  it('caps the number of fields and says how many more', () => {
    const many = Array.from({ length: MAX_EMAIL_FIELDS + 5 }, (_, i) => f(`k${i}`, `Field ${i}`))
    const { text, html } = build({ fields: many, data: {} })
    expect(text).toContain(`Field ${MAX_EMAIL_FIELDS - 1}:`)
    expect(text).not.toContain(`Field ${MAX_EMAIL_FIELDS}:`)
    expect(text).toContain('…and 5 more fields')
    expect(html).toContain('…and 5 more fields')
  })

  it('does not treat amounts or dates as phone numbers', () => {
    const { rows } = emailRows([f('amt', 'Amount', 'number'), f('d', 'Date', 'date'), f('pin', 'Pincode')], {
      amt: '1500000000',
      d: '2026-11-29',
      pin: '695001',
    })
    expect(rows.every((r) => r.link === null)).toBe(true)
  })
})

describe('safeHttpUrl', () => {
  it('accepts only http(s)', () => {
    expect(safeHttpUrl('https://a.com/x')).toBe('https://a.com/x')
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(safeHttpUrl('data:text/html,hi')).toBeNull()
    expect(safeHttpUrl('https://a.com/ x')).toBeNull()
  })
})

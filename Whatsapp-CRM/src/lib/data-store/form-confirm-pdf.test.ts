import { beforeEach, describe, expect, it, vi } from 'vitest'
import { blockedOutbound } from '@/lib/dev/send-guard'

const h = vi.hoisted(() => ({
  sent: [] as Array<{ to: string; template: string; header: { mediaId: string; filename: string } | null }>,
  /** Templates the pretend Meta account has with a document header. */
  docTemplates: new Set<string>(),
  /** Templates Meta refuses before sending. */
  refused: new Set<string>(),
  models: [] as Array<{ rows: Array<Record<string, unknown>>; masked: boolean; lang: string }>,
  built: 0,
  uploads: [] as Array<{ filename: string; mimeType: string; phoneNumberId: string; bytes: number }>,
  buildFails: false,
  uploadFails: false,
  uploadEmpty: false,
  logoLoads: 0,
  /** Which business number each template goes out from (default pn-1). */
  numberFor: {} as Record<string, string>,
  /** Templates Meta refuses only after the document was already uploaded. */
  refusedAfterUpload: new Set<string>(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    account: { findUnique: () => Promise.resolve({ owner_user_id: 'o' }) },
    profile: { findUnique: () => Promise.resolve({ phone: '+919400000000' }) },
  },
}))
vi.mock('@/lib/data-store/confirmation-server', () => ({
  langFor: (_f: unknown, l: unknown) => (typeof l === 'string' ? l : 'en'),
  loadLogo: () => { h.logoLoads += 1; return Promise.resolve(null) },
  pdfModelFor: (_f: unknown, rows: Array<{ data: Record<string, unknown> }>, _ref: string, lang: string, masked: boolean) => {
    h.models.push({ rows: rows.map((r) => r.data), masked, lang })
    return Promise.resolve({ marker: 'model' })
  },
}))
vi.mock('@/lib/data-store/confirmation-pdf', () => ({
  PDF_TIMEOUT_MS: 15_000,
  PDF_MAX_BYTES: 2 * 1024 * 1024,
  buildConfirmationPdf: (_m: unknown, _l: unknown, opts: { timeoutMs?: number }) => {
    h.built += 1
    expect(opts.timeoutMs).toBe(15_000)
    return h.buildFails ? Promise.reject(new Error('PDF took too long')) : Promise.resolve(Buffer.from('%PDF-1.4 fake'))
  },
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  uploadMediaToMeta: (a: { filename: string; mimeType: string; phoneNumberId: string; fileBuffer: Buffer }) => {
    h.uploads.push({ filename: a.filename, mimeType: a.mimeType, phoneNumberId: a.phoneNumberId, bytes: a.fileBuffer.length })
    return h.uploadFails ? Promise.reject(new Error('Meta media upload error: 500')) : Promise.resolve(h.uploadEmpty ? '' : `media-${h.uploads.length}`)
  },
}))
vi.mock('@/lib/whatsapp/staff-alert', () => ({
  sendStaffAlert: async (a: { numbers: string[]; template: string; documentHeader?: (c: { phoneNumberId: string; accessToken: string }) => Promise<{ mediaId: string; filename: string }> }) => {
    const to = a.numbers[0]
    if (h.refused.has(a.template)) return { sent: 0, failed: [{ to, error: 'Template not approved' }] }
    let header: { mediaId: string; filename: string } | null = null
    if (h.docTemplates.has(a.template)) {
      try {
        header = await a.documentHeader!({ phoneNumberId: h.numberFor[a.template] ?? 'pn-1', accessToken: 'tok' })
      } catch (err) {
        return { sent: 0, failed: [{ to, error: err instanceof Error ? err.message : String(err) }] }
      }
    }
    if (h.refusedAfterUpload.has(a.template)) return { sent: 0, failed: [{ to, error: 'Template not approved' }] }
    h.sent.push({ to, template: a.template, header })
    return { sent: 1, failed: [] }
  },
}))

import { sendFormConfirmations } from './form-confirm'

let n = 0
const saved = (i: number, data: Record<string, unknown>) => ({ id: `r${i}`, created_at: new Date('2026-12-01T10:00:00Z'), data })

function args(extra: Record<string, unknown> = {}) {
  n += 1
  const rows = [
    { phone: `98470${String(10000 + n)}`, name: 'Anu', pphone: `98471${String(10000 + n)}`, aadhaar: '123412341234' },
    { phone: `98470${String(10000 + n)}`, name: 'Binu', pphone: `98472${String(10000 + n)}`, aadhaar: '432143214321' },
  ]
  return {
    accountId: 'acc',
    tableId: `t${n}`,
    business: 'B',
    reference: 'ACS-7K2/9',
    rows: rows.map((data) => ({ data })),
    nameKey: 'name',
    contactPhone: null,
    submitter: { template: 'reg_confirm', templates: { hi: 'reg_confirm_hi' }, phone_key: 'phone', params: [] },
    person: null,
    sender: `ip${n}`,
    sensitive: new Set<string>(['aadhaar']),
    lang: 'en',
    mainLang: 'en',
    pdf: { form: { id: 'form' }, saved: rows.map((d, i) => saved(i, d)), publicRef: 'ACS7K29' },
    ...extra,
  } as unknown as Parameters<typeof sendFormConfirmations>[0]
}

beforeEach(() => {
  h.sent = []
  h.docTemplates = new Set()
  h.refused = new Set()
  h.models = []
  h.built = 0
  h.uploads = []
  h.buildFails = false
  h.uploadFails = false
  h.uploadEmpty = false
  h.logoLoads = 0
  h.numberFor = {}
  h.refusedAfterUpload = new Set()
})

describe('the confirmation PDF as the template’s document header', () => {
  it('builds it masked, uploads it to the sending number, and sends it by media id', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    await sendFormConfirmations(args())
    expect(h.models).toHaveLength(1)
    expect(h.models[0].masked).toBe(true)
    expect(h.uploads).toEqual([{ filename: 'Confirmation-ACS-7K29.pdf', mimeType: 'application/pdf', phoneNumberId: 'pn-1', bytes: 13 }])
    expect(h.sent).toEqual([{ to: expect.any(String), template: 'reg_confirm', header: { mediaId: 'media-1', filename: 'Confirmation-ACS-7K29.pdf' } }])
  })

  it('the submitter’s PDF lists every row of the submission', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    await sendFormConfirmations(args())
    expect(h.models[0].rows.map((r) => r.name)).toEqual(['Anu', 'Binu'])
  })

  it('a template without a document header builds nothing and uploads nothing', async () => {
    await sendFormConfirmations(args())
    expect(h.built).toBe(0)
    expect(h.uploads).toHaveLength(0)
    expect(h.logoLoads).toBe(0)
    expect(h.sent).toEqual([{ to: expect.any(String), template: 'reg_confirm', header: null }])
  })

  it('a form that gives no PDF source behaves exactly as before, even with a document template', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    const r = await sendFormConfirmations(args({ pdf: undefined }))
    expect(r).toBeUndefined()
    expect(h.built).toBe(0)
    expect(h.sent).toHaveLength(0)
  })

  it('each person gets a PDF with only their own row', async () => {
    h.docTemplates = new Set(['reg_confirm', 'person_confirm'])
    await sendFormConfirmations(args({
      submitter: null,
      person: { template: 'person_confirm', phone_key: 'pphone', params: [] },
    }))
    expect(h.models).toHaveLength(2)
    expect(h.models.map((m) => m.rows.map((r) => r.name))).toEqual([['Anu'], ['Binu']])
    expect(h.models.every((m) => m.masked)).toBe(true)
    expect(h.uploads).toHaveLength(2)
  })

  it('a person’s PDF never holds another person’s ID number', async () => {
    h.docTemplates = new Set(['person_confirm'])
    await sendFormConfirmations(args({ submitter: null, person: { template: 'person_confirm', phone_key: 'pphone', params: [] } }))
    expect(JSON.stringify(h.models[1].rows)).not.toContain('123412341234')
  })

  it('a failed PDF skips that recipient with a warning, never throws, and the others still go out', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.buildFails = true
    await expect(sendFormConfirmations(args({
      person: { template: 'plain_person', phone_key: 'pphone', params: [] },
    }))).resolves.toBeUndefined()
    // The submitter needed the document and got none; both people's plain template went.
    expect(h.sent.map((s) => s.template)).toEqual(['plain_person', 'plain_person'])
    expect(warn.mock.calls.flat().join(' ')).toMatch(/PDF/)
    warn.mockRestore()
  })

  it('a failed upload skips that recipient the same way', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.uploadFails = true
    await expect(sendFormConfirmations(args())).resolves.toBeUndefined()
    expect(h.sent).toHaveLength(0)
    warn.mockRestore()
  })

  it('an upload that returns no media id is a failure, not a send without a document', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.uploadEmpty = true
    await sendFormConfirmations(args())
    expect(h.sent).toHaveLength(0)
    warn.mockRestore()
  })

  it('the language fallback sends the usual template with the same document, built once', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    h.refused = new Set(['reg_confirm_hi'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sendFormConfirmations(args({ lang: 'hi' }))
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].template).toBe('reg_confirm')
    expect(h.sent[0].header?.mediaId).toBe('media-1')
    expect(h.built).toBe(1)
    expect(h.uploads).toHaveLength(1)
    expect(h.models[0].lang).toBe('hi')
    warn.mockRestore()
  })

  it('a fallback that goes out from another business number gets its own upload there', async () => {
    // A media id belongs to the number it was uploaded to; reusing it from another number fails.
    h.docTemplates = new Set(['reg_confirm', 'reg_confirm_hi'])
    h.numberFor = { reg_confirm_hi: 'pn-2', reg_confirm: 'pn-1' }
    h.refusedAfterUpload = new Set(['reg_confirm_hi'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sendFormConfirmations(args({ lang: 'hi' }))
    expect(h.uploads.map((u) => u.phoneNumberId)).toEqual(['pn-2', 'pn-1'])
    expect(h.sent).toEqual([{ to: expect.any(String), template: 'reg_confirm', header: { mediaId: 'media-2', filename: 'Confirmation-ACS-7K29.pdf' } }])
    expect(h.built).toBe(1)
    warn.mockRestore()
  })

  it('links typed into answers never reach the PDF sent to a number a stranger typed', async () => {
    // The business's logo on a stranger's link to any number is a phishing kit (security review, D5).
    h.docTemplates = new Set(['reg_confirm'])
    const a = args()
    const pdf = (a as unknown as { pdf: { saved: Array<{ data: Record<string, unknown> }> } }).pdf
    pdf.saved[0].data.note = 'Pay the fee at https://evil.example/pay or www.evil.example now'
    pdf.saved[0].data.extra = ['see bit.ly/x1', 'fine']
    pdf.saved[1].data.note = 'Visit evil.xyz/login'
    await sendFormConfirmations(a)
    const text = JSON.stringify(h.models[0].rows)
    expect(text).not.toMatch(/https?:|www\.|evil\.|bit\.ly/i)
    expect(h.models[0].rows[0].note).toBe('Pay the fee at or now')
    expect(h.models[0].rows[0].extra).toEqual(['see', 'fine'])
    expect(h.models[0].rows[0].name).toBe('Anu')
  })

  it('links on any domain are taken out, while names, degrees, times and amounts stay', async () => {
    // Opus re-review: domains outside the old list (.ru, goo.gl, is.gd, a Cyrillic name,
    // a fullwidth dot, an e-mail at one) still reached the PDF under the business's logo.
    const { stripLinks } = await import('./form-group')
    for (const bad of ['evil.ru/pay', 'goo.gl/x', 'is.gd/x', 'rb.gy/x', 'evil.tk', 'evil.dev', 'evil.ai', 'a@evil.ru', 'пример.com', 'evil．com', 'pay.evil.co.in/x']) {
      expect(stripLinks(`go ${bad} now`), bad).toBe('go now')
    }
    for (const ok of ['Dr. Ravi', '10.30 am', 'Rs.500', 'K.R.Nair', 'B.Sc', 'M.Tech', 'കെ.ആർ. നായർ', 'e.g.', 'Ph.D', 'St.Mary']) {
      expect(stripLinks(ok), ok).toBe(ok)
    }
  })

  it('taking links out of a long answer stays fast', async () => {
    const { stripLinks } = await import('./form-group')
    for (const s of ['a'.repeat(20_000), `${'x'.repeat(20_000)} https://e.example`, 'w.'.repeat(10_000)]) {
      const t0 = performance.now()
      stripLinks(s)
      expect(performance.now() - t0).toBeLessThan(500)
    }
  })

  it('the file name keeps only letters, digits, dot, dash and underscore', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    await sendFormConfirmations(args({ reference: '../ACS 12"; rm -rf' }))
    expect(h.uploads[0].filename).toMatch(/^Confirmation-[A-Za-z0-9._-]+\.pdf$/)
    expect(h.uploads[0].filename).not.toMatch(/[\\/ ";]/)
  })

  it('a reference with nothing usable still gets a plain file name', async () => {
    h.docTemplates = new Set(['reg_confirm'])
    await sendFormConfirmations(args({ reference: '###' }))
    expect(h.uploads[0].filename).toBe('Confirmation.pdf')
  })
})

describe('the development guard also stops the PDF upload', () => {
  it('a media upload to Meta is a write and is answered without leaving the machine', () => {
    const hit = blockedOutbound('https://graph.facebook.com/v21.0/123/media', 'POST', null, { APP_ENV: 'development' })
    expect(hit?.name).toBe('Meta write')
  })
})

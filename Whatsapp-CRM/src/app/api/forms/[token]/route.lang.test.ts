import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The language the submitter used: remembered on the row, and the
 * WhatsApp confirmation is built from that language's translations.
 */

const TOKEN = 'x'.repeat(40)

const h = vi.hoisted(() => ({
  created: [] as Array<Record<string, unknown>>,
  confirm: [] as Array<Record<string, unknown>>,
  pdfClaims: [] as Array<Record<string, unknown>>,
  languages: { main: 'en', extra: ['hi', 'ta'] } as unknown,
}))

vi.mock('@/lib/data-store/schema', () => ({ ensureDataStoreColumns: () => Promise.resolve() }))
vi.mock('@/lib/data-store/record-events', () => ({ afterRecordCreated: () => {} }))
vi.mock('@/lib/data-store/confirmation-link', () => ({ PDF_LINK_TTL_MS: 3600000, signPdfLink: (_t: string, c: Record<string, unknown>) => { h.pdfClaims.push(c); return 'signed' } }))
vi.mock('@/lib/data-store/form-confirm', () => ({ sendFormConfirmations: (a: Record<string, unknown>) => { h.confirm.push(a); return Promise.resolve() } }))
vi.mock('@/lib/data-store/public-form-server', () => ({
  FORM_TOKEN: /^[A-Za-z0-9_-]{20,80}$/,
  checkRenderTicket: () => 'ok',
  verifyPersonalLink: () => null,
  validateFormValues: (_f: unknown, values: Record<string, unknown>) => ({ ok: true, values }),
  publicFormSources: () => [{ path: 'opt:programme:Leadership', text: 'Leadership', where: '' }],
  loadPublicForm: () =>
    Promise.resolve({
      tableId: 't1',
      accountId: 'acc',
      businessName: 'Any Business',
      responses: 0,
      lookups: {},
      fields: [{ key: 'programme', label: 'Programme', type: 'text', required: true }],
      config: {
        enabled: true, success_message: null, closes_at: null, max_responses: null, one_per_person: false,
        consent_text: null, personal_only: false, rules: {}, group: { enabled: false, label: 'Participant', person_keys: [], min: 1, max: 10 },
        languages: h.languages,
        copy: {
          hi: { 'opt:programme:Leadership': { t: 'नेतृत्व', s: 'Leadership' } },
          ta: { 'opt:programme:Leadership': { t: 'old words', s: 'Something it used to say' } },
        },
        confirm_submitter: { template: 'reg', phone_key: '', params: ['field:programme'] },
        confirm_person: null,
        confirm_page: { enabled: true, title: null, summary_keys: [], person_keys: [], show_time: true, allow_print: true, allow_pdf: true, ref_prefix: null },
      },
    }),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    dataRecord: {
      count: () => Promise.resolve(0),
      findFirst: () => Promise.resolve(null),
      create: (a: { data: Record<string, unknown> }) => {
        const row = { id: 'bbbbbbbb-2222-4222-8222-222222222220', created_at: new Date('2026-10-29T10:00:00Z'), ...a.data }
        h.created.push(row)
        return Promise.resolve(row)
      },
    },
    $transaction: (ops: Array<Promise<unknown>>) => Promise.all(ops),
  },
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function send(body: Record<string, unknown>) {
  return POST(
    new Request(`http://x/api/forms/${TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.2.2.2' }, body: JSON.stringify({ ticket: 't', values: { programme: 'Leadership' }, ...body }) }),
    { params: Promise.resolve({ token: TOKEN }) },
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.created = []
  h.confirm = []
  h.pdfClaims = []
  h.languages = { main: 'en', extra: ['hi', 'ta'] }
})

describe('the language the submitter used', () => {
  it('is saved on the row and used for the confirmation, with that language’s translations', async () => {
    expect((await send({ lang: 'hi' })).status).toBe(200)
    expect(h.created[0].form_lang).toBe('hi')
    expect(h.confirm[0].lang).toBe('hi')
    expect(h.confirm[0].copy).toEqual({ 'opt:programme:Leadership': 'नेतृत्व' })
  })

  it('a language the form does not offer is ignored: the main language is used', async () => {
    await send({ lang: 'ar' })
    expect(h.created[0].form_lang).toBe('en')
    expect(h.confirm[0].lang).toBe('en')
    expect(h.confirm[0].copy).toEqual({})
  })

  it('no language sent: the main language', async () => {
    await send({})
    expect(h.created[0].form_lang).toBe('en')
  })

  it('a stale translation is never used', async () => {
    await send({ lang: 'ta' })
    expect(h.created[0].form_lang).toBe('ta')
    expect(h.confirm[0].copy).toEqual({})
  })

  it('not text at all is ignored', async () => {
    await send({ lang: { x: 1 } })
    expect(h.created[0].form_lang).toBe('en')
  })
})

describe('one language everywhere, however the browser spells it', () => {
  it.each(['HI', 'hi-IN', 'hi_IN'])('"%s" gives the same language on the row, the confirmation and the PDF link', async (spelled) => {
    const res = await send({ lang: spelled })
    expect(res.status).toBe(200)

    expect(h.created[0].form_lang).toBe('hi')
    expect(h.confirm[0].lang).toBe('hi')
    expect(h.confirm[0].copy).toEqual({ 'opt:programme:Leadership': 'नेतृत्व' })
    expect(h.pdfClaims[0]?.lang).toBe('hi')
  })
})

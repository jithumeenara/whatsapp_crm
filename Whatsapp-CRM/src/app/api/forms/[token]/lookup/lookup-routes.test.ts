import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loadPublicForm, loadRowsByRef, loadRowsByRecord } = vi.hoisted(() => ({ loadPublicForm: vi.fn(), loadRowsByRef: vi.fn(), loadRowsByRecord: vi.fn() }))

vi.mock('@/lib/data-store/public-form-server', async (orig) => ({ ...(await orig<typeof import('@/lib/data-store/public-form-server')>()), loadPublicForm }))
vi.mock('@/lib/data-store/confirmation-server', async (orig) => ({
  ...(await orig<typeof import('@/lib/data-store/confirmation-server')>()),
  loadRowsByRef,
  loadRowsByRecord,
  lookupPayload: async () => ({ fields: [], shared: { programme: 'Diploma' }, people: [] }),
  pdfModelFor: async () => ({}),
  loadLogo: async () => null,
}))
vi.mock('@/lib/data-store/confirmation-pdf', () => ({ buildConfirmationPdf: async () => Buffer.from('%PDF-1.7 fake') }))
vi.mock('@/lib/data-store/schema', () => ({ ensureDataStoreColumns: async () => {} }))
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { POST } from './route'
import { GET as pdfGET } from '../pdf/route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { signPdfLink } from '@/lib/data-store/confirmation-link'

const TOKEN = 'T'.repeat(43)
const REF = '7K2M-9QXD-R5TB'
const RID = '11111111-2222-4333-8444-555555555555'
const page = { enabled: true, lookup: true, allow_pdf: true, ref_prefix: 'REG' }
const form = (over: Record<string, unknown> = {}, fields: unknown[] = [{ key: 'phone', type: 'phone' }]) => ({
  tableId: 't', accountId: 'a', fields, config: { enabled: true, confirm_page: { ...page, ...over }, languages: { main: 'en', extra: [] } },
})
const rows = [{ id: RID, created_at: new Date('2026-12-01T00:00:00Z'), data: { phone: '+91 98765 44321' } }]

let ipN = 0
const post = (body: unknown, ip = `10.0.0.${++ipN}`) =>
  POST(new Request(`http://x/api/forms/${TOKEN}/lookup`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': ip } }), { params: Promise.resolve({ token: TOKEN }) })

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'test-secret'
  __resetRateLimitForTests()
  loadPublicForm.mockReset().mockResolvedValue(form())
  loadRowsByRef.mockReset().mockResolvedValue(rows)
  loadRowsByRecord.mockReset().mockResolvedValue(rows)
})

describe('finding a confirmation again', () => {
  it('shows it for the right reference and the right last four digits', async () => {
    const res = await post({ ref: `REG-${REF}`, last4: '4321' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.pdf).toMatch(new RegExp(`^/api/forms/${TOKEN}/pdf\\?t=`))
  })

  it('answers every failure the same way, and does the same one query each time', async () => {
    const miss = async (p: { body: unknown; setup?: () => void }) => {
      __resetRateLimitForTests()
      loadPublicForm.mockResolvedValue(form())
      loadRowsByRef.mockResolvedValue(rows)
      p.setup?.()
      loadRowsByRef.mockClear()
      const res = await post(p.body)
      return { status: res.status, body: await res.json(), queries: loadRowsByRef.mock.calls.length }
    }
    const cases: Array<Awaited<ReturnType<typeof miss>>> = []
    for (const p of [
      { body: { ref: REF, last4: '9999' } }, // wrong digits
      { body: { ref: REF, last4: '4321' }, setup: () => loadRowsByRef.mockResolvedValue([]) }, // unknown reference
      { body: { ref: 'nonsense', last4: '4321' } }, // not a reference
      { body: { ref: REF, last4: 'abc' } }, // no digits
      { body: { ref: REF }, }, // missing digits
      { body: 'not an object' },
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(form({ lookup: false })) }, // lookup off
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(form({}, [])) }, // the form had no phone
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(null) }, // no such form
    ]) cases.push(await miss(p))
    for (const c of cases) {
      expect(c.status).toBe(404)
      expect(c.body).toEqual(cases[0].body)
      expect(c.body.ok).toBe(false)
      expect(c.queries).toBe(1)
    }
  })

  it('is off unless the owner turned it on (default config)', async () => {
    loadPublicForm.mockResolvedValue(form({ lookup: false }))
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(404)
  })

  it('a record whose form had no phone number cannot be found, even with the right reference', async () => {
    loadPublicForm.mockResolvedValue(form({}, [{ key: 'name', type: 'text' }]))
    loadRowsByRef.mockResolvedValue([{ ...rows[0], data: { name: 'Anu' } }])
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(404)
  })

  it('gives no PDF link when the business has not switched the PDF on', async () => {
    loadPublicForm.mockResolvedValue(form({ allow_pdf: false }))
    const body = await (await post({ ref: REF, last4: '4321' })).json()
    expect(body.ok).toBe(true)
    expect(body.pdf).toBeNull()
  })

  it('stops guessing the digits: five tries on one reference, then it is limited — even from other addresses', async () => {
    for (let i = 0; i < 5; i++) expect((await post({ ref: REF, last4: String(1000 + i) })).status).toBe(404)
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(429)
  })

  it('limits one address across many references', async () => {
    const ip = '203.0.113.9'
    for (let i = 0; i < 10; i++) await post({ ref: `7K2M-9QXD-R5T${i}`, last4: '1234' }, ip)
    expect((await post({ ref: REF, last4: '4321' }, ip)).status).toBe(429)
  })
})

describe('the PDF link', () => {
  const get = (t: string | null) =>
    pdfGET(new Request(`http://x/api/forms/${TOKEN}/pdf${t ? `?t=${encodeURIComponent(t)}` : ''}`, { headers: { 'x-forwarded-for': `10.1.0.${++ipN}` } }), { params: Promise.resolve({ token: TOKEN }) })
  const link = (over: Record<string, unknown> = {}) => signPdfLink(TOKEN, { rid: RID, ref: REF, exp: Date.now() + 60_000, lang: 'en', ...over })

  it('serves a PDF for a good link', async () => {
    const res = await get(link())
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('is a plain 404 for a missing, forged or expired link', async () => {
    expect((await get(null)).status).toBe(404)
    expect((await get('abc.def')).status).toBe(404)
    expect((await get(link({ exp: Date.now() - 1 }))).status).toBe(404)
    expect((await get(link().replace(/.$/, 'x'))).status).toBe(404)
  })

  it('is a 404 when the PDF is off, the form is off, or the record is gone', async () => {
    loadPublicForm.mockResolvedValue(form({ allow_pdf: false }))
    expect((await get(link())).status).toBe(404)
    loadPublicForm.mockResolvedValue(null)
    expect((await get(link())).status).toBe(404)
    loadPublicForm.mockResolvedValue(form())
    loadRowsByRecord.mockResolvedValue([])
    expect((await get(link())).status).toBe(404)
  })
})

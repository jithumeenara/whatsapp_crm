import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  loadPublicForm: vi.fn(),
  loadRowsByRef: vi.fn(),
  loadRowsByRecord: vi.fn(),
  lookupPayload: vi.fn(),
  pdfModelFor: vi.fn(),
  isLocked: vi.fn(),
  recordFailure: vi.fn(),
}))
const { loadPublicForm, loadRowsByRef, loadRowsByRecord, lookupPayload, pdfModelFor, isLocked, recordFailure } = m

vi.mock('@/lib/data-store/public-form-server', async (orig) => ({ ...(await orig<typeof import('@/lib/data-store/public-form-server')>()), loadPublicForm: m.loadPublicForm }))
vi.mock('@/lib/data-store/confirmation-server', async (orig) => ({
  ...(await orig<typeof import('@/lib/data-store/confirmation-server')>()),
  loadRowsByRef: m.loadRowsByRef,
  loadRowsByRecord: m.loadRowsByRecord,
  lookupPayload: m.lookupPayload,
  pdfModelFor: m.pdfModelFor,
  loadLogo: async () => null,
}))
vi.mock('@/lib/data-store/confirmation-lockout', () => ({ isLocked: m.isLocked, recordFailure: m.recordFailure, MAX_FAILURES: 10 }))
vi.mock('@/lib/data-store/confirmation-pdf', () => ({ buildConfirmationPdf: async () => Buffer.from('%PDF-1.7 fake') }))
vi.mock('@/lib/data-store/schema', () => ({ ensureDataStoreColumns: async () => {} }))
vi.mock('@/lib/audit/actors', () => ({ publicConfirmationFound: async () => {} }))
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { POST } from './route'
import { GET as pdfGET } from '../pdf/route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { checkPdfLink, signPdfLink } from '@/lib/data-store/confirmation-link'

const TOKEN = 'T'.repeat(43)
const REF = '7K2M-9QXD-R5TB'
const RID = '11111111-2222-4333-8444-555555555555'
const page = { enabled: true, lookup: true, allow_pdf: true, ref_prefix: 'REG' }
const form = (over: Record<string, unknown> = {}, fields: unknown[] = [{ key: 'phone', type: 'phone', label: 'Phone' }], group?: unknown) => ({
  tableId: 't', accountId: 'a', fields,
  config: { enabled: true, confirm_page: { ...page, ...over }, languages: { main: 'en', extra: ['hi'] }, group: group ?? { enabled: false, person_keys: [] } },
})
const rows = [{ id: RID, created_at: new Date('2026-12-01T00:00:00Z'), data: { phone: '+91 98765 44321' } }]

let ipN = 0
const post = (body: unknown, ip = `10.0.0.${++ipN}`, extra: Record<string, string> = {}) =>
  POST(new Request(`http://x/api/forms/${TOKEN}/lookup`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-real-ip': ip, ...extra } }), { params: Promise.resolve({ token: TOKEN }) })

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'test-secret'
  __resetRateLimitForTests()
  loadPublicForm.mockReset().mockResolvedValue(form())
  loadRowsByRef.mockReset().mockResolvedValue(rows)
  loadRowsByRecord.mockReset().mockResolvedValue({ ref: REF, rows })
  lookupPayload.mockReset().mockResolvedValue({ fields: [], shared: { programme: 'Diploma' }, people: [] })
  pdfModelFor.mockReset().mockResolvedValue({})
  isLocked.mockReset().mockResolvedValue(false)
  recordFailure.mockReset().mockResolvedValue(1)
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
      { body: { ref: REF } }, // missing digits
      { body: 'not an object' },
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(form({ lookup: false })) }, // lookup off
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(form({}, [])) }, // the form had no phone
      { body: { ref: REF, last4: '4321' }, setup: () => loadPublicForm.mockResolvedValue(null) }, // no such form
      { body: { ref: REF, last4: '4321' }, setup: () => isLocked.mockResolvedValue(true) }, // locked after too many wrong tries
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

  it('stops guessing the digits: five tries on one reference, then it is limited, even from other addresses', async () => {
    for (let i = 0; i < 5; i++) expect((await post({ ref: REF, last4: String(1000 + i) })).status).toBe(404)
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(429)
  })

  it('limits one address across many references', async () => {
    const ip = '203.0.113.9'
    for (let i = 0; i < 10; i++) await post({ ref: `7K2M-9QXD-R5T${i}`, last4: '1234' }, ip)
    expect((await post({ ref: REF, last4: '4321' }, ip)).status).toBe(429)
  })

  it('an IPv6 network is one address: rotating inside a /64 does not give fresh tries (bug found in review)', async () => {
    for (let i = 0; i < 10; i++) await post({ ref: `7K2M-9QXD-R5T${i}`, last4: '1234' }, `2001:db8:1:2:${i}::${i + 1}`)
    expect((await post({ ref: REF, last4: '4321' }, '2001:db8:1:2:ffff::1')).status).toBe(429)
  })

  it('refuses a body over 2 KB without reading it', async () => {
    const res = await post({ ref: REF, last4: '4321' }, undefined, { 'content-length': '5000' })
    expect(res.status).toBe(404)
  })
})

describe('what a wrong try costs (durable lock)', () => {
  it('a wrong try on a real reference is counted in the database', async () => {
    await post({ ref: REF, last4: '9999' })
    expect(recordFailure).toHaveBeenCalledTimes(1)
    expect(recordFailure).toHaveBeenCalledWith('t', REF)
  })

  it('a try on a reference that does not exist writes nothing, so guessing cannot fill the table', async () => {
    loadRowsByRef.mockResolvedValue([])
    await post({ ref: REF, last4: '9999' })
    expect(recordFailure).not.toHaveBeenCalled()
  })

  it('a right answer is not counted and does not reset anything', async () => {
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(200)
    expect(recordFailure).not.toHaveBeenCalled()
  })

  it('a locked reference refuses even the right digits, and does not count again', async () => {
    isLocked.mockResolvedValue(true)
    expect((await post({ ref: REF, last4: '4321' })).status).toBe(404)
    expect((await post({ ref: REF, last4: '9999' })).status).toBe(404)
    expect(recordFailure).not.toHaveBeenCalled()
  })
})

describe('one member’s digits do not open the whole group (bug found in review)', () => {
  const groupForm = () =>
    form({}, [{ key: 'contact_phone', type: 'phone', label: 'Phone' }, { key: 'p_phone', type: 'phone', label: 'Phone' }, { key: 'name', type: 'text', label: 'Name' }],
      { enabled: true, label: 'Participant', person_keys: ['p_phone', 'name'], min: 1, max: 5 })
  const groupRows = [
    { id: RID, created_at: new Date(), data: { contact_phone: '+91 98765 11111', p_phone: '+91 98765 22222', name: 'Anu' } },
    { id: '22222222-2222-4333-8444-555555555555', created_at: new Date(), data: { contact_phone: '+91 98765 11111', p_phone: '+91 98765 33333', name: 'Binu' } },
  ]
  beforeEach(() => {
    loadPublicForm.mockResolvedValue(groupForm())
    loadRowsByRef.mockResolvedValue(groupRows)
  })

  it('the submitter’s digits open everyone, with a PDF whose details are masked', async () => {
    const body = await (await post({ ref: REF, last4: '1111' })).json()
    expect(body.ok).toBe(true)
    expect(lookupPayload.mock.calls[0][4]).toEqual({ kind: 'all' })
    expect(checkPdfLink(TOKEN, body.pdf.split('t=')[1] && decodeURIComponent(body.pdf.split('t=')[1]))?.masked).toBe(true)
  })

  it('one person’s own digits open that person only, and give no PDF of the batch', async () => {
    const body = await (await post({ ref: REF, last4: '3333' })).json()
    expect(body.ok).toBe(true)
    expect(lookupPayload.mock.calls[0][4]).toEqual({ kind: 'person', index: 1 })
    expect(body.pdf).toBeNull()
  })
})

describe('the PDF link', () => {
  const get = (t: string | null, query = '', ip = `10.1.0.${++ipN}`) =>
    pdfGET(new Request(`http://x/api/forms/${TOKEN}/pdf${t ? `?t=${encodeURIComponent(t)}${query}` : ''}`, { headers: { 'x-real-ip': ip } }), { params: Promise.resolve({ token: TOKEN }) })
  const link = (over: Record<string, unknown> = {}) => signPdfLink(TOKEN, { rid: RID, ref: REF, exp: Date.now() + 60_000, lang: 'en', masked: false, ...over })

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
    expect((await get(link().replace(/.$/, (c) => (c === 'x' ? 'y' : 'x')))).status).toBe(404)
  })

  it('is a 404 when the PDF is off, the form is off, or the record is gone', async () => {
    loadPublicForm.mockResolvedValue(form({ allow_pdf: false }))
    expect((await get(link())).status).toBe(404)
    loadPublicForm.mockResolvedValue(null)
    expect((await get(link())).status).toBe(404)
    loadPublicForm.mockResolvedValue(form())
    loadRowsByRecord.mockResolvedValue(null)
    expect((await get(link())).status).toBe(404)
  })

  it('a link signed for another reference does not open this record', async () => {
    loadRowsByRecord.mockResolvedValue({ ref: 'ZZZZ-ZZZZ-ZZZZ', rows })
    expect((await get(link())).status).toBe(404)
  })

  it('forged links cost nothing: the signature is checked before the limits count (bug found in review)', async () => {
    const ip = '198.51.100.7'
    for (let i = 0; i < 40; i++) expect((await get(`forged${i}.sig`, '', ip)).status).toBe(404)
    expect((await get(link(), '', ip)).status).toBe(200)
  })

  it('the language is the signed one: a ?lang= in the address changes nothing (bug found in review)', async () => {
    const res = await get(link({ lang: 'en' }), '&lang=hi')
    expect(res.status).toBe(200)
    expect(pdfModelFor.mock.calls[0][3]).toBe('en')
  })

  it('a link from the lookup page keeps its masks', async () => {
    await get(link({ masked: true }))
    expect(pdfModelFor.mock.calls[0][4]).toBe(true)
  })
})

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

/**
 * An agent may download their OWN Agent report card as a PDF, nothing
 * else: no other format, no other report, no one else's card.
 */

const ME = '11111111-1111-4111-8111-111111111111'
const TEAMMATE = '22222222-2222-4222-8222-222222222222'
const OUTSIDER = '33333333-3333-4333-8333-333333333333'

const h = vi.hoisted(() => ({
  role: 'agent' as string,
  builds: [] as Array<{ key: string; userId: string | null; subject: unknown }>,
  files: [] as string[],
  audits: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error { readonly status = 403 }
  return {
    ForbiddenError,
    requireRole: () => Promise.resolve({ userId: ME, accountId: 'acc-1', role: h.role }),
    assertPageAccess: () => {},
    toErrorResponse: (e: { message?: string; status?: number }) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}), audit: (_c: unknown, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() } }))
vi.mock('@/lib/reports/doc/business', () => ({ loadDocBusiness: () => Promise.resolve({ business: { name: 'Biz', lines: [], taxId: null, logo: null, brandColor: null }, language: 'en' }) }))
vi.mock('@/lib/reports/doc/pdf', () => ({ docToPdf: () => { h.files.push('pdf'); return Promise.resolve(Buffer.from('%PDF-1.7')) } }))
vi.mock('@/lib/reports/doc/xlsx', () => ({ docToXlsx: () => { h.files.push('xlsx'); return Promise.resolve(Buffer.from('PK')) } }))
vi.mock('@/lib/reports/doc/pptx', () => ({ docToPptx: () => { h.files.push('pptx'); return Promise.resolve(Buffer.from('PK')) } }))
vi.mock('@/lib/reports/doc/member', () => ({
  findMember: (accountId: string, userId: string) =>
    Promise.resolve(accountId === 'acc-1' && userId === TEAMMATE ? { userId, name: 'Asha' } : null),
}))
const doc = (key: string) => ({ key, title: key, period: { kind: 'week', firstDay: '2026-11-09', lastDay: '2026-11-15', timeZone: 'Asia/Kolkata' }, scope: 'team', blocks: [], generatedAt: '' })
for (const [mod, fn, key] of [['all', 'allReport', 'all'], ['leads', 'leadReport', 'leads'], ['agents', 'agentReport', 'agents'], ['sales', 'salesReport', 'sales'], ['spending', 'spendingReport', 'spending'], ['ads', 'adReport', 'ads']] as const) {
  vi.doMock(`@/lib/reports/doc/reports/${mod}`, () => ({
    [fn]: (c: { userId: string | null; subject?: unknown }) => { h.builds.push({ key, userId: c.userId, subject: c.subject ?? null }); return Promise.resolve(doc(key)) },
  }))
}

const call = async (key: string, qs = '') => {
  const { GET } = await import('./route')
  return GET(new NextRequest(`http://x/api/reports/doc/${key}?${qs}`), { params: Promise.resolve({ key }) })
}

beforeAll(async () => { await import('./route') }, 60_000)
beforeEach(() => { h.role = 'agent'; h.builds = []; h.files = []; h.audits = [] })

describe('agent downloads their own report card', () => {
  it('own PDF works, built for the caller only, and is audited', async () => {
    const res = await call('agents', 'format=pdf')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(h.files).toEqual(['pdf'])
    expect(h.builds).toEqual([{ key: 'agents', userId: ME, subject: { userId: ME, name: null, self: true } }])
    expect(h.audits).toHaveLength(1)
  })

  it('?member=other is ignored: the PDF is still their own card', async () => {
    const res = await call('agents', `format=pdf&member=${TEAMMATE}`)
    expect(res.status).toBe(200)
    expect(h.builds.map((b) => b.userId)).toEqual([ME])
  })

  it('Excel and slides of the card, and any file of another report, stay refused', async () => {
    expect((await call('agents', 'format=xlsx')).status).toBe(403)
    expect((await call('agents', 'format=pptx')).status).toBe(403)
    expect((await call('leads', 'format=pdf')).status).toBe(403)
    expect((await call('all', 'format=pdf')).status).toBe(403)
    expect((await call('sales', 'format=pdf')).status).toBe(403)
    expect(h.files).toEqual([])
    expect(h.builds).toEqual([])
  })

  it("a supervisor downloads a teammate's card of this business, never another business's", async () => {
    h.role = 'supervisor'
    expect((await call('agents', `format=pdf&member=${TEAMMATE}`)).status).toBe(200)
    expect(h.builds).toEqual([{ key: 'agents', userId: TEAMMATE, subject: { userId: TEAMMATE, name: 'Asha', self: false } }])
    h.builds = []
    expect((await call('agents', `format=pdf&member=${OUTSIDER}`)).status).toBe(404)
    expect(h.builds).toEqual([])
  })
})

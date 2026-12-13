import { beforeAll, describe, expect, it, vi } from 'vitest'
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
  user: 'u0',
  builds: [] as Array<{ key: string; userId: string | null; subject: unknown }>,
  files: [] as string[],
  audits: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => {
  class ForbiddenError extends Error { readonly status = 403 }
  return {
    ForbiddenError,
    requireRole: () => Promise.resolve({ userId: h.user, accountId: 'acc-1', role: h.role }),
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

describe('own-card PDFs share an account-wide limit', () => {
  it('many agents cannot use up every PDF build: after 20 a minute in one business the next is 429, and a supervisor is not held by it', async () => {
    h.role = 'agent'
    const codes: number[] = []
    for (let u = 0; u < 4; u++) {
      h.user = 'agent' + u
      for (let i = 0; i < 6; i++) codes.push((await call('agents', 'format=pdf')).status)
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(20)
    expect(codes.filter((c) => c === 429)).toHaveLength(4)
    h.role = 'supervisor'
    h.user = 'boss'
    expect((await call('agents', 'format=pdf')).status).toBe(200)
  })
})

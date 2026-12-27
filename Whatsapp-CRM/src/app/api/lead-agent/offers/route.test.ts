import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Step 7a: offers are written by admins only, every field checked on the server, ending clears unsent drafts. */
const h = vi.hoisted(() => ({
  role: 'admin',
  created: [] as Array<Record<string, unknown>>,
  active: 0,
  template: null as { name: string; language: string | null; body_text: string } | null,
  offer: { id: 'o1' } as { id: string } | null,
  dup: null as { id: string } | null,
  templateWhere: [] as unknown[],
  ended: 1,
  offerWhere: [] as unknown[],
  updateWhere: [] as unknown[],
  cleared: [] as unknown[][],
  audits: [] as unknown[],
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    const rank: Record<string, number> = { agent: 1, supervisor: 2, admin: 3, owner: 4 }
    if (rank[h.role] < rank[min]) return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
    return Promise.resolve({ accountId: 'acc', userId: 'me', role: h.role })
  },
  toErrorResponse: (e: { message: string; status?: number }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: (_c: unknown, e: unknown) => { h.audits.push(e); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => Response.json({}, { status: 429 }) }))
vi.mock('@/lib/lead-agent/win-back', () => ({
  MAX_ACTIVE_OFFERS: 5, MAX_DAYS_AHEAD: 90, MAX_OFFER_TEXT: 500,
  clearOfferDrafts: (...a: unknown[]) => { h.cleared.push(a); return Promise.resolve(3) },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    leadSettings: { findUnique: () => Promise.resolve({ close_enquiry_reasons: [{ label: 'Converted / Enrolled' }, { label: 'Budget Issue' }, { label: 'Not Interested' }, { label: 'Duplicate' }], funnel_stages: [{ key: 'gone_cold', label: 'Went cold', outcome: 'lost' }, { key: 'paid', label: 'Paid', outcome: 'won' }] }) },
    messageTemplate: { findFirst: (a: unknown) => { h.templateWhere.push(a); return Promise.resolve(h.template) }, findMany: () => Promise.resolve([]) },
    leadAgentOffer: {
      count: () => Promise.resolve(h.active),
      create: (a: { data: Record<string, unknown> }) => { h.created.push(a.data); return Promise.resolve({ id: 'new1' }) },
      findFirst: (a: { where: Record<string, unknown> }) => {
        if ('offer_text' in a.where) return Promise.resolve(h.dup)
        h.offerWhere.push(a); return Promise.resolve(h.offer)
      },
      findMany: () => Promise.resolve([]),
      updateMany: (a: unknown) => { h.updateWhere.push(a); return Promise.resolve({ count: h.ended }) },
    },
    $queryRaw: () => Promise.resolve([]),
  },
}))

import { NextRequest } from 'next/server'
import { GET, POST } from './route'
import { PATCH } from './[id]/route'

const DAY = 86_400_000
const good = () => ({ offer_text: '  Rs 2,000 off until 31 Jan.  ', reasons: ['Budget Issue'], ends_at: new Date(Date.now() + 10 * DAY).toISOString() })
const post = async (body: unknown) => {
  const res = await POST(new NextRequest('http://x/api/lead-agent/offers', { method: 'POST', body: JSON.stringify(body) }))
  return { status: res.status, json: await res.json() }
}
const patch = async (id: string, body: unknown) => {
  const res = await PATCH(new NextRequest(`http://x/api/lead-agent/offers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) })
  return { status: res.status, json: await res.json() }
}
const UUID = '11111111-2222-4333-8444-555555555555'

beforeEach(() => {
  h.role = 'admin'; h.created = []; h.active = 0; h.template = null; h.offer = { id: UUID }; h.ended = 1
  h.offerWhere = []; h.updateWhere = []; h.cleared = []; h.audits = []; h.dup = null; h.templateWhere = []
})

describe('POST /api/lead-agent/offers', () => {
  it('a good offer is saved for this account, by this person, fields copied one by one', async () => {
    const r = await post({ ...good(), account_id: 'other', status: 'ended', created_by: 'x', id: 'evil' })
    expect(r.status).toBe(200)
    expect(h.created[0]).toMatchObject({ account_id: 'acc', created_by: 'me', status: 'active', offer_text: 'Rs 2,000 off until 31 Jan.', reasons: ['Budget Issue'], template: null })
    expect(h.created[0]).not.toHaveProperty('id')
    expect(h.audits).toHaveLength(1)
  })
  it('agents and supervisors cannot make one', async () => {
    h.role = 'supervisor'
    expect((await post(good())).status).toBe(403)
    expect(h.created).toHaveLength(0)
  })
  it.each([
    ['no text', { offer_text: '   ' }],
    ['text too long', { offer_text: 'x'.repeat(501) }],
    ['no reasons', { reasons: [] }],
    ['a reason not in the business\'s list', { reasons: ['Made up'] }],
    ['a reason that is not text', { reasons: [5] }],
    ['no end date', { ends_at: undefined }],
    ['an end date that is not a date', { ends_at: 'soon' }],
    ['an end date in the past', { ends_at: new Date(Date.now() - DAY).toISOString() }],
    ['more than 90 days ahead', { ends_at: new Date(Date.now() + 91 * DAY).toISOString() }],
    ['a template that is not approved', { template: 'nope' }],
  ])('%s: refused with a plain message, nothing saved', async (_n, change) => {
    const r = await post({ ...good(), ...change })
    expect(r.status).toBe(400)
    expect(typeof r.json.error).toBe('string')
    expect(h.created).toHaveLength(0)
  })
  it('a template with two variables: refused', async () => {
    h.template = { name: 't', language: 'en', body_text: 'Hi {{1}} {{2}}' }
    expect((await post({ ...good(), template: 't' })).status).toBe(400)
  })
  it('an approved one-variable template: saved with its language', async () => {
    h.template = { name: 't', language: 'ml', body_text: 'Hi {{1}}' }
    expect((await post({ ...good(), template: 't' })).status).toBe(200)
    expect(h.created[0]).toMatchObject({ template: 't', template_language: 'ml' })
  })
  it('a lost funnel stage is accepted by its key; a hidden default is not', async () => {
    expect((await post({ ...good(), reasons: ['gone_cold'] })).status).toBe(200)
    expect((await post({ ...good(), reasons: ['Converted / Enrolled'] })).status).toBe(400)
  })
  it('the same running offer twice (two tabs, a retry): the first one is returned, nothing new made', async () => {
    h.dup = { id: 'o9' }
    const r = await post(good())
    expect(r.json).toMatchObject({ ok: true, id: 'o9', existing: true })
    expect(h.created).toHaveLength(0)
  })
  it('the template is found by name and language', async () => {
    h.template = { name: 't', language: 'ml', body_text: 'Hi {{1}}' }
    await post({ ...good(), template: 't', template_language: 'ml' })
    expect(h.templateWhere[0]).toMatchObject({ where: { account_id: 'acc', name: 't', status: 'APPROVED', language: 'ml' } })
  })
  it('five running already: refused', async () => {
    h.active = 5
    expect((await post(good())).status).toBe(409)
    expect(h.created).toHaveLength(0)
  })
  it('not JSON: refused', async () => {
    const res = await POST(new NextRequest('http://x/api/lead-agent/offers', { method: 'POST', body: 'nope' }))
    expect(res.status).toBe(400)
  })
})

describe('GET /api/lead-agent/offers', () => {
  it('agents cannot read it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
  })
  it('supervisors read the list and the reasons', async () => {
    h.role = 'supervisor'
    const j = await (await GET()).json()
    // A win, a duplicate and a wrong enquiry are not lost sales; a lost stage is shown by its label and stored by its key.
    expect(j.reasons).toEqual([{ key: 'Budget Issue', label: 'Budget Issue' }, { key: 'Not Interested', label: 'Not Interested' }, { key: 'gone_cold', label: 'Went cold' }])
    expect(j.offers).toEqual([])
  })
})

describe('PATCH /api/lead-agent/offers/[id]', () => {
  it('ends it in this account only, conditionally, and clears its unsent drafts', async () => {
    const r = await patch(UUID, { action: 'end' })
    expect(r.status).toBe(200)
    expect(h.offerWhere[0]).toMatchObject({ where: { id: UUID, account_id: 'acc' } })
    expect(h.updateWhere[0]).toMatchObject({ where: { id: UUID, account_id: 'acc', status: 'active' }, data: { status: 'ended', ended_by: 'me' } })
    expect(h.cleared[0]).toEqual(['acc', UUID])
    expect(h.audits).toHaveLength(1)
  })
  it('ending twice: still fine, still clears, audited once', async () => {
    h.ended = 0
    expect((await patch(UUID, { action: 'end' })).status).toBe(200)
    expect(h.cleared).toHaveLength(1)
    expect(h.audits).toHaveLength(0)
  })
  it('another account\'s offer: not found, nothing changed', async () => {
    h.offer = null
    expect((await patch(UUID, { action: 'end' })).status).toBe(404)
    expect(h.updateWhere).toHaveLength(0)
    expect(h.cleared).toHaveLength(0)
  })
  it('a bad id or any other change: refused', async () => {
    expect((await patch('../x', { action: 'end' })).status).toBe(404)
    expect((await patch(UUID, { action: 'delete' })).status).toBe(400)
    expect((await patch(UUID, { status: 'active' })).status).toBe(400)
    expect(h.updateWhere).toHaveLength(0)
  })
  it('a supervisor cannot end one', async () => {
    h.role = 'supervisor'
    expect((await patch(UUID, { action: 'end' })).status).toBe(403)
  })
})

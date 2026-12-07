import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'owner',
  rows: [] as Array<Record<string, unknown>>,
  listArgs: [] as unknown[],
  coreCalls: [] as Array<Record<string, unknown>>,
  coreResult: { ok: true, message: 'Done.' } as Record<string, unknown>,
  audits: [] as Array<unknown[]>,
  rate: true,
  sampleCalls: 0,
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }
const ID = '11111111-1111-4111-8111-111111111111'
const LEAD = '22222222-2222-4222-8222-222222222222'
const PERSON = '33333333-3333-4333-8333-333333333333'

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.role })
  },
  assertPageAccess: () => {},
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() }, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: h.rate }),
  rateLimitResponse: () => Response.json({ error: 'Too many requests.' }, { status: 429 }),
}))
vi.mock('@/lib/db', () => ({ prisma: { profile: { findFirst: () => Promise.resolve({ full_name: 'Jithul K' }) } } }))
vi.mock('@/lib/lead-agent/decisions/store', async (orig) => ({
  ...(await orig<typeof import('@/lib/lead-agent/decisions/store')>()),
  listOpen: (acc: string, opts: unknown) => { h.listArgs.push([acc, opts]); return Promise.resolve(h.rows) },
}))
vi.mock('@/lib/lead-agent/decisions/core', () => ({
  core: {
    answer: (a: Record<string, unknown>) => { h.coreCalls.push({ fn: 'answer', ...a }); return Promise.resolve(h.coreResult) },
    answerWithText: (a: Record<string, unknown>) => { h.coreCalls.push({ fn: 'text', ...a }); return Promise.resolve(h.coreResult) },
  },
}))
vi.mock('@/lib/lead-agent/decisions/sample', () => ({
  sendSampleAsk: () => { h.sampleCalls++; return Promise.resolve({ decisionId: ID, delivered: 2 }) },
}))

import { GET } from './route'
import { POST } from './[id]/route'
import { POST as SAMPLE } from './sample/route'

const row = (over: Record<string, unknown>) => ({
  id: ID, kind: 'make_lead', status: 'pending', level: 'owner', urgent: false, lead_id: null,
  question: { headline: 'Anu wrote', fields: [], options: [{ key: 'make_lead', label: 'Make it a lead' }] }, answer: null,
  created_at: new Date('2026-12-07T10:00:00Z'), escalate_at: null, default_at: null, snooze_until: null, ...over,
})
const get = (qs = '') => GET({ nextUrl: new URL(`http://x/api/lead-agent/decisions${qs}`) } as never)
const post = (body: unknown, id = ID) => POST(new Request('http://x', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }) as never, { params: Promise.resolve({ id }) })

beforeEach(() => { h.role = 'owner'; h.rows = []; h.listArgs = []; h.coreCalls = []; h.coreResult = { ok: true, message: 'Done.' }; h.audits = []; h.rate = true; h.sampleCalls = 0 })

describe('GET /api/lead-agent/decisions', () => {
  it('agents and viewers get nothing', async () => {
    h.role = 'agent'
    expect((await get()).status).toBe(403)
  })
  it('an empty list is an empty list, not an error', async () => {
    expect(await (await get()).json()).toEqual({ items: [] })
  })
  it('lists the caller\'s own workspace only, and a bad lead id is a 400', async () => {
    h.rows = [row({})]
    const res = await get(`?lead_id=${LEAD}`)
    expect(h.listArgs[0]).toEqual(['acc', { leadId: LEAD, limit: 50 }])
    const b = await res.json()
    expect(b.items[0]).toMatchObject({ id: ID, can_answer: true })
    expect((await get('?lead_id=abc')).status).toBe(400)
  })
  it('a supervisor sees only what was escalated to supervisors', async () => {
    h.role = 'supervisor'
    h.rows = [row({ id: 'a', level: 'owner' }), row({ id: 'b', level: 'supervisor' })]
    const items = (await (await get()).json()).items
    expect(items.map((i: { id: string }) => i.id)).toEqual(['b'])
    expect(items[0].can_answer).toBe(true)
  })
  it('never returns raw rows (no answer, no reply_ref)', async () => {
    h.rows = [row({ answer: { reply: 'secret' }, reply_ref: { telegram: {} } })]
    const item = (await (await get()).json()).items[0]
    expect(item).not.toHaveProperty('answer')
    expect(item).not.toHaveProperty('reply_ref')
    expect(item).not.toHaveProperty('account_id')
  })
})

describe('POST /api/lead-agent/decisions/[id]', () => {
  it('passes a button to the core with the caller\'s account and name, and audits it', async () => {
    const res = await post({ option: 'make_lead' })
    expect(res.status).toBe(200)
    expect(h.coreCalls[0]).toMatchObject({ fn: 'answer', accountId: 'acc', decisionId: ID, option: 'make_lead', actor: { userId: 'u1', firstName: 'Jithul', via: 'app' } })
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0][1]).toMatchObject({ action: 'record.updated', target: { type: 'lead_agent_decision', id: ID }, meta: { choice: 'make_lead' } })
  })
  it('accepts agent:<uuid> and nothing else that is not a known option', async () => {
    expect((await post({ option: `agent:${PERSON}` })).status).toBe(200)
    expect((await post({ option: 'agent:not-a-uuid' })).status).toBe(400)
    expect((await post({ option: 'drop_table' })).status).toBe(400)
    expect((await post({ option: 5 })).status).toBe(400)
    expect((await post({})).status).toBe(400)
    expect(h.coreCalls).toHaveLength(1)
  })
  it('typed text goes to answerWithText; non-text is refused', async () => {
    expect((await post({ text: 'The fee is 5000.' })).status).toBe(200)
    expect(h.coreCalls[0]).toMatchObject({ fn: 'text', text: 'The fee is 5000.' })
    expect((await post({ text: 12 })).status).toBe(400)
  })
  it('turns each core failure into the right status, and does not audit a failure', async () => {
    const cases: Array<[string, number]> = [['not_found', 404], ['already_decided', 409], ['expired', 410], ['not_allowed', 403], ['bad_option', 400], ['blocked', 409]]
    for (const [code, status] of cases) {
      h.coreResult = { ok: false, code, message: 'Nope.' }
      const res = await post({ option: 'pool' })
      expect(res.status).toBe(status)
      expect((await res.json()).message ?? 'x').toBeDefined()
    }
    expect(h.audits).toHaveLength(0)
  })
  it('a bad id, a bad body, a viewer and a flood are all refused before the core is called', async () => {
    expect((await post({ option: 'pool' }, 'not-a-uuid')).status).toBe(404)
    expect((await post('{nope')).status).toBe(400)
    h.rate = false
    expect((await post({ option: 'pool' })).status).toBe(429)
    h.rate = true; h.role = 'agent'
    expect((await post({ option: 'pool' })).status).toBe(403)
    expect(h.coreCalls).toHaveLength(0)
  })
})

describe('POST /api/lead-agent/decisions/sample', () => {
  it('admins only, audited, and says how many it reached', async () => {
    h.role = 'supervisor'
    expect((await SAMPLE(new Request('http://x', { method: 'POST' }) as never)).status).toBe(403)
    expect(h.sampleCalls).toBe(0)
    h.role = 'admin'
    const res = await SAMPLE(new Request('http://x', { method: 'POST' }) as never)
    expect(res.status).toBe(200)
    expect((await res.json()).delivered).toBe(2)
    expect(h.audits[0][1]).toMatchObject({ action: 'record.created', target: { type: 'lead_agent_decision' } })
  })
  it('is rate limited', async () => {
    h.rate = false
    expect((await SAMPLE(new Request('http://x', { method: 'POST' }) as never)).status).toBe(429)
    expect(h.sampleCalls).toBe(0)
  })
})

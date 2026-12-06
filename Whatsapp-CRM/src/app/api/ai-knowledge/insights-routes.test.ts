import { beforeEach, describe, expect, it, vi } from 'vitest'

// Who may call the new knowledge-insight routes, and that every read and
// write is scoped to the caller's account. The business logic behind them
// has its own tests; here the libraries are stubs that record the account
// they were given.

const RANK: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }
const h = vi.hoisted(() => ({
  role: 'supervisor',
  pageGranted: true,
  calls: [] as Array<[string, ...unknown[]]>,
  itemOwned: true,
  scope: '' as string,
  saveFeedbackArgs: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth/account', () => {
  class Forbidden extends Error { name = 'Forbidden' }
  const ctx = () => ({ accountId: 'acc', userId: 'me', role: h.role })
  return {
    requireRole: async (min: string) => {
      if (RANK[h.role] < RANK[min]) throw new Forbidden('role')
      return ctx()
    },
    requirePageAccess: async (page: string, min: string) => {
      if (RANK[h.role] < RANK[min] || !h.pageGranted) throw new Forbidden(`page ${page}`)
      return ctx()
    },
    toErrorResponse: (e: unknown) => {
      if ((e as Error).name === 'Forbidden') return Response.json({ error: 'no' }, { status: 403 })
      throw e
    },
  }
})
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
  RATE_LIMITS: { aiBatch: {} },
}))
vi.mock('@/lib/ai/knowledge', () => ({ chunkDocument: () => [{ title: 't', text: 'piece one' }] }))
vi.mock('@/lib/db', () => ({
  prisma: {
    aiKnowledgeItem: {
      findFirst: async (a: { where: { account_id: string } }) => {
        h.calls.push(['item.findFirst', a.where.account_id])
        return h.itemOwned && a.where.account_id === 'acc' ? { id: 'x', kind: 'text', name: 'n', question: null, answer: null, content: 'c' } : null
      },
    },
    $queryRaw: async (q: { values: unknown[] }) => { h.calls.push(['raw', ...q.values]); return [{ question: 'q', answer: 'a' }] },
    $executeRaw: async (q: { values: unknown[] }) => { h.calls.push(['exec', ...q.values]); return 1 },
  },
}))
vi.mock('@/lib/ai/knowledge-insights/insights', () => ({
  buildKnowledgeInsights: async (w: { accountId: string }, _now?: Date, scope?: string) => { h.calls.push(['insights', w.accountId]); h.scope = scope ?? ''; return { gaps: [] } },
}))
vi.mock('@/lib/ai/knowledge-insights/qa', () => ({
  cleanQa: (q: unknown, a: unknown) => {
    if (typeof q !== 'string' || !q.trim() || typeof a !== 'string' || !a.trim()) throw new (class extends Error {})('need both')
    return { question: q, answer: a }
  },
  createQaEntry: async (acc: string, q: string) => { h.calls.push(['createQa', acc, q]); return { id: 'Q1', name: 'n' } },
  QaInputError: class QaInputError extends Error {},
}))
vi.mock('@/lib/ai/knowledge-insights/suggestions', () => ({
  findSuggestions: async (acc: string) => { h.calls.push(['find', acc]); return { ok: true, created: 1, searched: 2 } },
  listPendingSuggestions: async (acc: string) => { h.calls.push(['list', acc]); return [] },
}))
vi.mock('@/lib/ai/knowledge-insights/feedback', () => ({
  saveFeedback: async (i: { accountId: string; action: string }) => { h.calls.push(['feedback', i.accountId, i.action]); h.saveFeedbackArgs.push(i as unknown as Record<string, unknown>); return { ok: true, id: 'F', item_id: null, action: 'none' } },
}))
vi.mock('@/lib/ai/knowledge-insights/versions', () => ({
  listVersions: async (acc: string) => { h.calls.push(['versions', acc]); return [] },
  getVersion: async (acc: string) => { h.calls.push(['version', acc]); return { id: 'v' } },
  snapshotItemVersion: async (acc: string) => { h.calls.push(['snapshot', acc]); return 'v1' },
}))
vi.mock('@/lib/ai/knowledge-insights/expiry', () => ({
  noticeExpiringKnowledge: async (acc: string) => { h.calls.push(['expiry', acc]); return { notified: 1, entries: ['a'] } },
}))

import { GET as insightsGet } from './insights/route'
import { POST as qaPost } from './insights/qa/route'
import { GET as sugGet, POST as sugPost } from './insights/suggestions/route'
import { PATCH as sugPatch } from './insights/suggestions/[id]/route'
import { POST as expiryPost } from './insights/expiry/route'
import { GET as chunksGet } from './insights/chunks/route'
import { POST as feedbackPost } from './feedback/route'
import { GET as versionsGet, POST as versionsPost } from './versions/route'

const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const json = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })
const url = (p: string) => `http://x${p}`
const sug = (action: string) => sugPatch(new Request(url('/s'), { method: 'PATCH', body: JSON.stringify({ action }) }), { params: Promise.resolve({ id: U1 }) })

beforeEach(() => { h.role = 'supervisor'; h.pageGranted = true; h.calls = []; h.itemOwned = true; h.scope = ''; h.saveFeedbackArgs = [] })

type Case = { name: string; min: string; run: () => Promise<Response> }
const cases: Case[] = [
  { name: 'insights GET', min: 'supervisor', run: () => insightsGet(new Request(url('/i'))) },
  { name: 'qa POST', min: 'supervisor', run: () => qaPost(new Request(url('/q'), json({ question: 'q', answer: 'a' }))) },
  { name: 'suggestions GET', min: 'supervisor', run: () => sugGet() },
  { name: 'suggestions POST', min: 'supervisor', run: () => sugPost(new Request(url('/s'), { method: 'POST' })) },
  { name: 'suggestion approve', min: 'supervisor', run: () => sug('approve') },
  { name: 'suggestion dismiss', min: 'supervisor', run: () => sug('dismiss') },
  { name: 'expiry POST', min: 'admin', run: () => expiryPost(new Request(url('/e'), { method: 'POST' })) },
  { name: 'chunks GET', min: 'admin', run: () => chunksGet(new Request(url(`/c?id=${U1}`))) },
  { name: 'feedback POST (flag only)', min: 'agent', run: () => feedbackPost(new Request(url('/f'), json({ message_id: U1 }))) },
  { name: 'feedback POST (create Q&A)', min: 'supervisor', run: () => feedbackPost(new Request(url('/f'), json({ message_id: U1, action: 'create', correct_answer: 'a' }))) },
  { name: 'versions GET', min: 'admin', run: () => versionsGet(new Request(url(`/v?item_id=${U1}`))) },
  { name: 'versions POST', min: 'admin', run: () => versionsPost(new Request(url('/v'), json({ item_id: U1 }))) },
]

describe('roles', () => {
  for (const c of cases) {
    it(`${c.name}: needs ${c.min}`, async () => {
      const ranks = Object.keys(RANK)
      for (const role of ranks) {
        h.role = role
        h.calls = []
        const res = await c.run()
        if (RANK[role] >= RANK[c.min]) {
          expect(res.status, `${role} should pass`).toBeLessThan(400)
        } else {
          expect(res.status, `${role} should be refused`).toBe(403)
          expect(h.calls, 'nothing was read or written for a refused caller').toEqual([])
        }
      }
    })
  }

  it('the AI Quality page grant is required for the data routes, even for an owner', async () => {
    h.role = 'owner'; h.pageGranted = false
    expect((await insightsGet(new Request(url('/i')))).status).toBe(403)
    expect((await sugGet()).status).toBe(403)
    expect(h.calls).toEqual([])
  })
})

describe('account scoping', () => {
  it('every library and query is given the caller\'s account, never one from the request', async () => {
    await insightsGet(new Request(url('/i?account_id=other')))
    await qaPost(new Request(url('/q'), json({ question: 'q', answer: 'a', account_id: 'other' })))
    await sugGet(); await sugPost(new Request(url('/s'), { method: 'POST' }))
    await sug('dismiss'); await sug('approve')
    await expiryPost(new Request(url('/e'), { method: 'POST' }))
    await feedbackPost(new Request(url('/f'), json({ message_id: U1, account_id: 'other' })))
    await versionsPost(new Request(url('/v'), json({ item_id: U1 })))
    expect(h.calls.length).toBeGreaterThan(8)
    for (const [name, ...args] of h.calls) {
      expect(args, name).not.toContain('other')
      if (['insights', 'createQa', 'list', 'find', 'expiry', 'feedback', 'snapshot'].includes(name)) expect(args[0]).toBe('acc')
      if (name === 'raw' || name === 'exec') expect(args, `${name} filters by account`).toContain('acc')
    }
  })

  it('an entry of another account is not found by chunks or versions', async () => {
    h.itemOwned = false
    h.role = 'admin'
    expect((await chunksGet(new Request(url(`/c?id=${U1}`)))).status).toBe(404)
    h.role = 'admin'
    expect((await versionsGet(new Request(url(`/v?item_id=${U1}`)))).status).toBe(404)
    expect((await versionsPost(new Request(url('/v'), json({ item_id: U2 })))).status).toBe(404)
    expect(h.calls.some(([n]) => n === 'snapshot' || n === 'versions')).toBe(false)
  })
})

describe('input checks', () => {
  it('rejects a non-id and a missing message', async () => {
    h.role = 'admin'
    expect((await chunksGet(new Request(url('/c?id=1; drop table')))).status).toBe(404)
    expect((await feedbackPost(new Request(url('/f'), json({ message_id: 'nope' })))).status).toBe(400)
    expect((await feedbackPost(new Request(url('/f'), json({ message_id: U1, action: 'delete' })))).status).toBe(400)
    expect((await sugPatch(new Request(url('/s'), { method: 'PATCH', body: JSON.stringify({ action: 'x' }) }), { params: Promise.resolve({ id: U1 }) })).status).toBe(400)
    expect((await sugPatch(new Request(url('/s'), { method: 'PATCH', body: '{}' }), { params: Promise.resolve({ id: 'zzz' }) })).status).toBe(404)
  })
})

describe('what each role is shown and who is recorded', () => {
  it('a supervisor gets the customer-only view of the entry lists; admin and owner get all', async () => {
    for (const [role, scope] of [['supervisor', 'customer'], ['admin', 'all'], ['owner', 'all']] as const) {
      h.role = role
      h.scope = ''
      await insightsGet(new Request(url('/i')))
      expect(h.scope, role).toBe(scope)
    }
  })

  it('the feedback route hands the callers own role and id to the library, never ones from the body', async () => {
    h.role = 'agent'
    await feedbackPost(new Request(url('/f'), json({ message_id: U1, role: 'owner', user_id: 'x' })))
    expect(h.saveFeedbackArgs[0]).toMatchObject({ role: 'agent', userId: 'me', accountId: 'acc' })
  })
})

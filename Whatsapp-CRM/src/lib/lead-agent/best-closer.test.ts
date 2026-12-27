import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Prisma } from '@prisma/client'

// Lead AI step 6b: "Best closer" gives a new lead to whoever wins most leads like it.
const h = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>,
  open: [] as Array<Record<string, unknown>>,
  record: [] as Array<Record<string, unknown>>,
  queried: [] as Prisma.Sql[],
  groupWhere: [] as Array<Record<string, unknown>>,
  turns: [] as string[][],
  failRecord: false,
  fallback: [] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { groupBy: (a: { where: Record<string, unknown> }) => { h.groupWhere.push(a.where); return Promise.resolve(h.open) } },
    $queryRaw: (q: Prisma.Sql) => { h.queried.push(q); return h.failRecord ? Promise.reject(new Error('timeout')) : Promise.resolve(h.record) },
  },
}))
vi.mock('@/lib/flows/agent-routing', () => ({ findAgents: () => Promise.resolve(h.agents) }))
vi.mock('@/lib/agents/assign', () => ({
  chooseAssignee: (a: Record<string, unknown>) => { h.fallback.push(a); return Promise.resolve({ userId: 'u-ben', name: 'Ben', reason: 'Ben — next in turn' }) },
}))
vi.mock('@/lib/agents/rotation', () => ({
  takeTurn: (_a: string, _s: string, c: Array<{ userId: string }>) => { h.turns.push(c.map((x) => x.userId)); return Promise.resolve(c[0] ?? null) },
}))

import { chooseBestCloser, LOAD_GAP, pickBestCloser, type CloserFacts } from './best-closer'
import { normalizeAssignMethod, routeDoubt } from './routing'

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001'
const NOW = new Date('2026-12-27T06:00:00Z')

function person(userId: string, over: Partial<CloserFacts> = {}): CloserFacts {
  return { userId, fullName: userId.toUpperCase(), role: 'agent', online: true, onShift: true, openLeads: 2, sourceClosed: 0, sourceWon: 0, closed: 0, won: 0, ...over }
}

describe('pickBestCloser', () => {
  it('the person who wins most leads from this source gets it, with the numbers', () => {
    const p = pickBestCloser([
      person('asha', { sourceClosed: 12, sourceWon: 9, closed: 30, won: 12 }),
      person('ben', { sourceClosed: 10, sourceWon: 2, closed: 40, won: 20 }),
    ], 'instagram')
    expect(p.pool.map((f) => f.userId)).toEqual(['asha'])
    expect(p.why).toBe('best closer: won 9 of 12 leads from Instagram')
  })
  it('too few closed leads of this source in the team: judged on all leads', () => {
    const p = pickBestCloser([
      person('asha', { sourceClosed: 3, sourceWon: 3, closed: 30, won: 6 }),
      person('ben', { sourceClosed: 2, sourceWon: 0, closed: 30, won: 18 }),
    ], 'instagram')
    expect(p.pool.map((f) => f.userId)).toEqual(['ben'])
    expect(p.why).toBe('best closer: won 18 of 30 leads')
  })
  it('one lucky win is not a best closer: rates are pulled to the team average', () => {
    const p = pickBestCloser([
      person('new', { closed: 1, won: 1 }),
      person('steady', { closed: 40, won: 24 }),
      person('slow', { closed: 40, won: 8 }),
    ], null)
    expect(p.pool.map((f) => f.userId)).toEqual(['steady'])
  })
  it('only people signed in and on shift; nobody available leaves it in the pool', () => {
    const facts = [person('asha', { online: false, closed: 20, won: 18 }), person('ben', { onShift: false, closed: 20, won: 2 })]
    expect(pickBestCloser(facts, null)).toMatchObject({ pool: [], why: 'nobody in the team is available right now' })
    const p = pickBestCloser([...facts, person('cara', { closed: 20, won: 15 }), person('dev', { closed: 20, won: 3 })], null)
    expect(p.pool.map((f) => f.userId)).toEqual(['cara'])
  })
  it(`nobody gets a lead while they hold more than ${LOAD_GAP} open leads above the least busy`, () => {
    const p = pickBestCloser([
      person('star', { openLeads: 1 + LOAD_GAP + 1, closed: 30, won: 27 }),
      person('ok', { openLeads: 1, closed: 30, won: 20 }),
      person('meh', { openLeads: 2, closed: 30, won: 6 }),
    ], null)
    expect(p.pool.map((f) => f.userId)).toEqual(['ok'])
    expect(p.busySkipped).toBe(1)
    // At exactly the gap they still get it.
    const q = pickBestCloser([person('star', { openLeads: 1 + LOAD_GAP, closed: 30, won: 27 }), person('ok', { openLeads: 1, closed: 30, won: 12 })], null)
    expect(q.pool.map((f) => f.userId)).toEqual(['star'])
  })
  it('no won leads yet, or nobody stands out: the team takes turns', () => {
    const none = pickBestCloser([person('a'), person('b')], 'website')
    expect(none.pool).toHaveLength(2)
    expect(none.why).toMatch(/next in turn/)
    const same = pickBestCloser([person('a', { closed: 10, won: 5 }), person('b', { closed: 10, won: 5 })], null)
    expect(same.pool).toHaveLength(2)
    expect(same.why).toMatch(/next in turn/)
  })
  it('two equal best closers take turns between them, the weaker one is left out', () => {
    const p = pickBestCloser([person('a', { closed: 20, won: 15 }), person('b', { closed: 20, won: 15 }), person('c', { closed: 20, won: 2 })], null)
    expect(p.pool.map((f) => f.userId).sort()).toEqual(['a', 'b'])
  })
  it('the team is the agents and supervisors; a business with only owners/admins uses everybody', () => {
    const p = pickBestCloser([person('boss', { role: 'owner', closed: 30, won: 29 }), person('agent', { closed: 30, won: 3 }), person('agent2', { closed: 30, won: 1 })], null)
    expect(p.pool.map((f) => f.userId)).toEqual(['agent'])
    const q = pickBestCloser([person('boss', { role: 'owner', closed: 30, won: 20 }), person('adm', { role: 'admin', closed: 30, won: 3 })], null)
    expect(q.pool.map((f) => f.userId)).toEqual(['boss'])
  })
  it('when everybody free is below the team average (the strong closers are away), nobody is called best: turns', () => {
    const p = pickBestCloser([
      person('star', { online: false, closed: 40, won: 30 }),
      person('a', { closed: 10, won: 2 }),
      person('b', { closed: 10, won: 1 }),
    ], null)
    expect(p.pool).toHaveLength(2)
    expect(p.why).toBe('nobody available stands out, so next in turn')
  })
  it('the source is judged from 10 closed team leads of it; spaces and capitals do not matter', () => {
    // Overall b is the stronger closer; on Instagram a is.
    const facts = (aSrc: number, bSrc: number) => [
      person('a', { sourceClosed: aSrc, sourceWon: aSrc, closed: 40, won: 10 }),
      person('b', { sourceClosed: bSrc, sourceWon: 0, closed: 40, won: 30 }),
    ]
    expect(pickBestCloser(facts(5, 4), 'instagram').pool.map((f) => f.userId)).toEqual(['b']) // 9 closed: all leads
    expect(pickBestCloser(facts(5, 5), '  Instagram ').pool.map((f) => f.userId)).toEqual(['a']) // 10 closed: by source
    expect(pickBestCloser(facts(5, 5), '  Instagram ').why).toBe('best closer: won 5 of 5 leads from Instagram')
    expect(pickBestCloser(facts(5, 5), '   ').pool.map((f) => f.userId)).toEqual(['b'])
    expect(pickBestCloser(facts(5, 5), null).pool.map((f) => f.userId)).toEqual(['b'])
  })
  it('the only one left because the others hold many open leads: said so', () => {
    expect(pickBestCloser([person('a', { openLeads: 0 }), person('b', { openLeads: 20, closed: 10, won: 9 })], null).why).toBe('the only one without many open leads')
  })
  it('only one person free: they get it, said plainly', () => {
    expect(pickBestCloser([person('a', { closed: 10, won: 0 }), person('b', { online: false, closed: 10, won: 9 })], null).why).toBe('the only one available')
  })
})

describe('chooseBestCloser', () => {
  beforeEach(() => {
    h.agents = [
      { userId: 'u-asha', fullName: 'Asha', role: 'agent', online: true, onShift: true },
      { userId: 'u-ben', fullName: 'Ben', role: 'agent', online: true, onShift: true },
    ]
    h.open = [{ assigned_to: 'u-asha', _count: { _all: 2 } }]
    h.record = [
      { user_id: 'u-asha', closed: 30, won: 20, source_closed: 12, source_won: 10 },
      { user_id: 'u-ben', closed: 30, won: 5, source_closed: 10, source_won: 1 },
    ]
    h.queried = []; h.groupWhere = []; h.turns = []; h.failRecord = false; h.fallback = []
  })
  it('every query is this account’s, closed leads counted like Reports, and the reason names the person', async () => {
    const c = await chooseBestCloser({ accountId: ACC, source: 'Instagram', now: NOW, scope: 'lead-agent' })
    expect(c).toEqual({ userId: 'u-asha', name: 'Asha', reason: 'Asha — best closer: won 10 of 12 leads from Instagram' })
    expect(h.groupWhere[0]).toMatchObject({ account_id: ACC })
    const q = h.queried[0]
    expect(q.values).toContain(ACC)
    expect(q.values).toContain('instagram')
    expect(q.sql).toMatch(/l\.account_id = \?::uuid/)
    expect(q.sql).toContain("l.status = 'closed'")
    expect(q.sql).toContain('l.converted_at IS NULL AND l.lost_at >=')
    expect(h.turns).toHaveLength(0) // one clear best: no turn taken
  })
  it('nobody available: left in the pool with the reason', async () => {
    h.agents = h.agents.map((a) => ({ ...a, online: false }))
    expect(await chooseBestCloser({ accountId: ACC, source: null, now: NOW, scope: 'lead-agent' })).toEqual({
      userId: null, name: null, reason: 'nobody in the team is available right now — left in the pool',
    })
  })
  it('nobody stands out: next in turn on the agent’s own queue', async () => {
    h.record = []
    const c = await chooseBestCloser({ accountId: ACC, source: null, now: NOW, scope: 'lead-agent' })
    expect(h.turns).toEqual([['u-asha', 'u-ben']])
    expect(c.reason).toBe('Asha — no won leads to learn from yet, so next in turn')
  })
  it('the closing record cannot be read: the team takes turns instead, never an unassigned lead', async () => {
    h.failRecord = true
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = await chooseBestCloser({ accountId: ACC, source: null, now: NOW, scope: 'lead-agent' })
    expect(h.fallback).toEqual([{ accountId: ACC, method: 'round_robin', scope: 'lead-agent' }])
    expect(c).toEqual({ userId: 'u-ben', name: 'Ben', reason: 'Ben — next in turn (best closer could not be worked out just now)' })
    err.mockRestore()
  })
  it('open leads exclude AI-suggested ones, as the score does', async () => {
    await chooseBestCloser({ accountId: ACC, source: null, now: NOW, scope: 'lead-agent' })
    expect(h.groupWhere[0]).toMatchObject({ ai_suggested: false })
  })
  it('a workspace with no people: nothing queried, left in the pool', async () => {
    h.agents = []
    const c = await chooseBestCloser({ accountId: ACC, source: null, now: NOW, scope: 'lead-agent' })
    expect(c.userId).toBeNull()
    expect(h.queried).toHaveLength(0)
  })
})

describe('routing knows the new choice', () => {
  it('best_closer is kept; unknown values are still round robin', () => {
    expect(normalizeAssignMethod('best_closer')).toBe('best_closer')
    expect(normalizeAssignMethod('best')).toBe('round_robin')
  })
  it('it only asks the owner when nobody is available (it takes turns on a tie)', () => {
    const a = (userId: string, online: boolean) => ({ userId, role: 'agent', online, onShift: true, openConversations: 3 })
    expect(routeDoubt('best_closer', undefined, [a('x', false)])).toBe('nobody_available')
    expect(routeDoubt('best_closer', undefined, [a('x', true), a('y', true)])).toBeNull()
  })
})

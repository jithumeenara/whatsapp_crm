import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const BR = '11111111-1111-4111-8111-111111111111'
const NUM = '33333333-3333-4333-8333-333333333333'
const L1 = '44444444-4444-4444-8444-444444444444'

const h = vi.hoisted(() => ({
  sql: [] as string[], cfg: [] as Array<Record<string, unknown>>, tx: 0, audits: [] as Array<Record<string, unknown>>, rows: [] as Array<{ id: string; previous: string | null }>,
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ userId: 'u1', accountId: 'acc-1', role: 'owner' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message?: string; status?: number }) => NextResponse.json({ error: String(e?.message) }, { status: e?.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}), audit: (_c: unknown, e: Record<string, unknown>) => { h.audits.push(e); return Promise.resolve() } }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (_c: unknown, _a: unknown, o: Record<string, unknown>) => { h.cfg.push(o); return Promise.resolve() } }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => NextResponse.json({}, { status: 429 }) }))
const text = (s: TemplateStringsArray) => s.join('?').replace(/\s+/g, ' ')
vi.mock('@/lib/db', () => ({
  prisma: {
    branch: { findFirst: async () => ({ id: BR, name: 'North', is_active: true }) },
    // Statements are recorded as text; inside $transaction they are plain results.
    $executeRaw: (s: TemplateStringsArray) => { h.sql.push(text(s)); return Promise.resolve(1) },
    $queryRaw: (s: TemplateStringsArray) => { h.sql.push(text(s)); return Promise.resolve(h.rows.length ? h.rows : [{ own: null, from_number: null, counted: null, numbers: 1, stamped: 0 }]) },
    $transaction: async (ops: Promise<unknown>[]) => { h.tx++; return Promise.all(ops) },
  },
}))

import { PUT as PUT_NUMBER, GET as GET_NUMBER } from '../whatsapp/numbers/[id]/branch/route'
import { PUT as PUT_LEAD } from '../leads/[id]/branch/route'
import { POST as BULK } from '../leads/bulk-branch/route'

const json = (b: unknown) => new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify(b) })
const ctx = (id: string) => ({ params: Promise.resolve({ id }) })
beforeEach(() => { h.sql = []; h.tx = 0; h.audits = []; h.rows = [] })

describe('one branch rule: a lead keeps the branch it was stamped with', () => {
  it('giving a number a branch stamps it, in one transaction, on that number\'s leads with no branch yet', async () => {
    expect((await PUT_NUMBER(json({ branch_id: BR }), ctx(NUM))).status).toBe(200)
    // One statement = one transaction: the number and its leads change together or not at all.
    const stamp = h.sql.find((s) => /UPDATE whatsapp_config/.test(s) && /UPDATE leads/.test(s) && /branch_id IS NULL/.test(s))
    expect(stamp, h.sql.join('\n')).toBeTruthy()
    expect(stamp).toMatch(/account_id = \?::uuid/)
    expect(stamp).toMatch(/l\.whatsapp_config_id = old\.id/)
  })
  it('clearing a number\'s branch stamps nothing', async () => {
    await PUT_NUMBER(json({ branch_id: null }), ctx(NUM))
    // The stamp is guarded: with no branch it matches nothing. (The real-SQL test checks the effect.)
    expect(h.sql.every((s) => !/UPDATE leads/.test(s) || /old\.stamp IS NOT NULL/.test(s))).toBe(true)
  })
  it('"use the number\'s branch" on one lead sets the number\'s current active branch, or none', async () => {
    expect((await PUT_LEAD(json({ branch_id: null }), ctx(L1))).status).toBe(200)
    const up = h.sql.find((s) => /UPDATE leads/.test(s))!
    expect(up).toMatch(/whatsapp_config/)
    expect(up).toMatch(/is_active/)
    expect(up).toMatch(/account_id/)
  })
  it('bulk "use the number\'s branch" does the same, returns ids, and audits ids with each previous branch', async () => {
    h.rows = [{ id: L1, previous: BR }]
    const res = await BULK(json({ ids: [L1], branch_id: null }))
    expect(res.status).toBe(200)
    expect((await res.json()).updated).toBe(1)
    const up = h.sql.find((s) => /UPDATE leads/.test(s))!
    expect(up).toMatch(/RETURNING/)
    expect(up).toMatch(/whatsapp_config/)
    expect(h.audits[0].meta).toMatchObject({ op: 'branch_cleared', changed: [{ id: L1, previous: BR }] })
  })
  it('bulk set to a branch audits ids and previous too, capped at 200', async () => {
    h.rows = Array.from({ length: 250 }, (_, i) => ({ id: `id${i}`, previous: null }))
    await BULK(json({ ids: [L1], branch_id: BR }))
    expect((h.audits[0].meta as { changed: unknown[] }).changed).toHaveLength(200)
    expect(h.audits[0].meta).toMatchObject({ count: 250 })
  })
})

describe('number branch: audit and the count behind the confirm', () => {
  it('the audit records the previous branch, how many leads were stamped and the first 200 ids', async () => {
    h.cfg.length = 0
    h.rows = [{ numbers: 1, previous: BR, stamped: 250, ids: Array.from({ length: 250 }, (_, i) => `id${i}`) } as never]
    expect((await PUT_NUMBER(json({ branch_id: BR }), ctx(NUM))).status).toBe(200)
    const meta = h.cfg[0].meta as { previous: string | null; stamped: number; ids: string[] }
    expect(meta.previous).toBe(BR)
    expect(meta.stamped).toBe(250)
    expect(meta.ids).toHaveLength(200)
  })
  it('the number branch statement checks the branch is an active one of this business inside the write', async () => {
    await PUT_NUMBER(json({ branch_id: BR }), ctx(NUM))
    const st = h.sql.find((s) => /UPDATE whatsapp_config/.test(s))!
    expect(st).toMatch(/EXISTS \(SELECT 1 FROM branches WHERE id = \?::uuid AND account_id = \?::uuid AND is_active = true\)/)
  })
  it('the lead statements are guarded the same way and only touch leads that change', async () => {
    await PUT_LEAD(json({ branch_id: BR }), ctx(L1))
    const st = h.sql.find((s) => /UPDATE leads/.test(s))!
    expect(st).toMatch(/IS DISTINCT FROM/)
    expect(st).toMatch(/EXISTS \(SELECT 1 FROM branches WHERE id = \?::uuid AND account_id = \?::uuid AND is_active = true\)/)
  })
  it('GET gives the count of earlier leads a first branch would place', async () => {
    h.rows = [{ n: 7 } as never]
    const res = await GET_NUMBER(new NextRequest('http://x/api/whatsapp/numbers/x/branch'), ctx(NUM))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ earlier_leads: 7 })
  })
  it('bulk says how many leads became Unassigned for having no number', async () => {
    h.rows = [{ id: L1, previous: BR, next: null, no_number: true }, { id: 'b', previous: BR, next: null, no_number: false }] as never
    const res = await BULK(json({ ids: [L1, NUM], branch_id: null }))
    expect((await res.json()).unassigned).toBe(1)
  })
})

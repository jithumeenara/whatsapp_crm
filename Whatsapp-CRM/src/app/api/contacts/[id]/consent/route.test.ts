import { beforeEach, describe, expect, it, vi } from 'vitest'

// Lead AI step 7c: the consent history of one contact (and contacts merged into it), in the account only.
const ID = '11111111-2222-4333-8444-555555555555'
const h = vi.hoisted(() => ({
  contact: { id: '11111111-2222-4333-8444-555555555555', created_at: new Date('2026-03-02T05:00:00Z') } as null | { id: string; created_at: Date },
  contactWhere: null as null | Record<string, unknown>,
  mergedWhere: [] as Array<Record<string, unknown>>,
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  failNames: false,
  denied: false,
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => (h.denied ? Promise.reject(Object.assign(new Error('Not allowed'), { status: 403 })) : Promise.resolve({ accountId: 'acc', userId: 'me', role: 'viewer' })),
  toErrorResponse: (e: { message: string; status?: number }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: (a: { where: Record<string, unknown> }) => { h.contactWhere = a.where; return Promise.resolve(h.contact) },
      findMany: (a: { where: { merged_into_contact_id: { in: string[] } } }) => {
        h.mergedWhere.push(a.where)
        const into = a.where.merged_into_contact_id.in
        // A was merged into B ("old-copy"), B into this contact.
        if (into.includes('11111111-2222-4333-8444-555555555555')) return Promise.resolve([{ id: 'old-copy', created_at: new Date('2026-04-01T00:00:00Z') }])
        if (into.includes('old-copy')) return Promise.resolve([{ id: 'older-copy', created_at: new Date('2025-11-05T00:00:00Z') }])
        return Promise.resolve([])
      },
    },
    profile: { findMany: (a: { where: Record<string, unknown> }) => { expect(a.where).toMatchObject({ account_id: 'acc' }); return Promise.resolve([{ user_id: 'u1', full_name: 'Anu Joseph' }]) } },
    $queryRaw: (q: { sql: string; values: unknown[] }) => {
      h.queries.push({ sql: q.sql, values: q.values })
      if (h.failNames && q.sql.includes('SELECT status, source, at, changed_by')) return Promise.reject(new Error('column "changed_by" does not exist'))
      return Promise.resolve([
        { status: 'opted_out', source: 'staff', at: new Date('2026-12-20T10:00:00Z'), changed_by: h.failNames ? null : 'u1' },
        { status: 'opted_in', source: 'stop_keyword', at: new Date('2026-12-01T10:00:00Z'), changed_by: null },
      ])
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'

const get = (id = ID) => GET(new NextRequest(`http://x/api/contacts/${id}/consent`), { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.contact = { id: ID, created_at: new Date('2026-03-02T05:00:00Z') }
  h.contactWhere = null; h.mergedWhere = []; h.queries = []; h.failNames = false; h.denied = false
})

describe('GET /api/contacts/[id]/consent', () => {
  it('newest first with who changed it; includes contacts merged in, in several steps; scoped to the account', async () => {
    const j = await (await get()).json()
    expect(h.contactWhere).toEqual({ id: ID, account_id: 'acc' })
    expect(h.mergedWhere[0]).toEqual({ account_id: 'acc', merged_into_contact_id: { in: [ID] } })
    expect(h.mergedWhere[1]).toEqual({ account_id: 'acc', merged_into_contact_id: { in: ['old-copy'] } })
    expect(h.queries[0].sql).toContain('account_id = ?::uuid')
    expect(h.queries[0].values).toEqual(expect.arrayContaining(['acc', ID, 'old-copy', 'older-copy']))
    expect(j).toEqual({
      timeZone: 'Asia/Kolkata',
      // The earliest of the merged records.
      firstContactAt: '2025-11-05T00:00:00.000Z',
      more: false,
      events: [
        { status: 'opted_out', source: 'staff', at: '2026-12-20T10:00:00.000Z', by: 'Anu Joseph' },
        { status: 'opted_in', source: 'stop_keyword', at: '2026-12-01T10:00:00.000Z', by: null },
      ],
    })
    // Never the phone number or internal ids.
    expect(JSON.stringify(j)).not.toMatch(/phone|u1|old-copy|older-copy/)
  })

  it('another account\'s contact or a bad id: not found, nothing read', async () => {
    h.contact = null
    expect((await get()).status).toBe(404)
    expect(h.queries).toEqual([])
    expect((await get('nope')).status).toBe(404)
  })

  it('no role: refused', async () => {
    h.denied = true
    expect((await get()).status).toBe(403)
  })

  it('a server without migration 250 still shows the history, without names', async () => {
    h.failNames = true
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const j = await (await get()).json()
    spy.mockRestore()
    expect(j.events).toHaveLength(2)
    expect(j.events[0].by).toBeNull()
  })
})

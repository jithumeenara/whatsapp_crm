import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug: a brand-new account opening the Leads page sends two settings
// reads at once. Both try to create the account's settings row; the
// second loses the race on the unique account_id and Prisma throws
// P2002, which came back as a 500 even though the row now exists.

const h = vi.hoisted(() => ({
  upsertError: null as null | Error,
  upserts: 0,
  clashAfterFirst: false,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: '00000000-0000-0000-0000-00000000000a', userId: 'me', role: 'agent' }),
  toErrorResponse: () => new Response(JSON.stringify({ error: 'Something went wrong' }), { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $executeRaw: async () => 0,
    $queryRaw: async () => [{ auto_lead_creation: true, scoring_mode: 'quality' }],
    leadSettings: {
      upsert: async () => {
        h.upserts++
        if (h.upsertError) throw h.upsertError
        if (h.clashAfterFirst && h.upserts > 1) throw uniqueClash()
        return {}
      },
    },
  },
}))

import { GET } from './route'

function uniqueClash(): Error {
  return Object.assign(new Error('Unique constraint failed on the fields: (`account_id`)'), { code: 'P2002' })
}

beforeEach(() => {
  h.upsertError = null
  h.upserts = 0
  h.clashAfterFirst = false
})

describe('GET /api/leads/settings on a new account', () => {
  it('reads the settings when a parallel request created the row first (unique clash)', async () => {
    h.upsertError = uniqueClash()
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.auto_lead_creation).toBe(true)
    expect(body.scoring_mode).toBe('quality')
  })

  it('still reports any other database error', async () => {
    h.upsertError = Object.assign(new Error('connection lost'), { code: 'P1001' })
    const res = await GET()
    expect(res.status).toBe(500)
  })

  it('two reads at once both succeed', async () => {
    h.clashAfterFirst = true
    const [a, b] = await Promise.all([GET(), GET()])
    expect(h.upserts).toBe(2)
    expect([a.status, b.status]).toEqual([200, 200])
  })
})

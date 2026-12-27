import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 7b: one lead's card hears "May be fake" and why, only for a lead the person may see.
const LEAD = '11111111-2222-4333-8444-555555555555'
const h = vi.hoisted(() => ({
  visible: [] as Array<{ id: string; title: string }>,
  flagWhere: null as null | Record<string, unknown>,
  flag: null as null | { reasons: string[] },
}))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'agent' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: () => Promise.resolve(h.visible) },
    leadAgentAction: { findMany: () => Promise.resolve([]) },
    leadFakeFlag: { findFirst: (a: { where: Record<string, unknown> }) => { h.flagWhere = a.where; return Promise.resolve(h.flag) } },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'

const get = async () => (await GET(new NextRequest(`http://x/api/lead-agent/actions?lead_id=${LEAD}`))).json()

beforeEach(() => { h.visible = [{ id: LEAD, title: 'Anu' }]; h.flagWhere = null; h.flag = null })

describe('fake note on the lead card', () => {
  it('flagged: the reasons come back, read within the account', async () => {
    h.flag = { reasons: ['The name looks like a test.'] }
    const j = await get()
    expect(j.fake).toEqual(['The name looks like a test.'])
    expect(h.flagWhere).toEqual({ lead_id: LEAD, account_id: 'acc', flagged_at: { not: null } })
  })

  it('not flagged: no field', async () => {
    expect((await get()).fake).toBeUndefined()
  })

  it('a lead out of the person\'s scope: never read', async () => {
    h.visible = []
    h.flag = { reasons: ['x'] }
    const j = await get()
    expect(j.fake).toBeUndefined()
    expect(h.flagWhere).toBeNull()
  })
})

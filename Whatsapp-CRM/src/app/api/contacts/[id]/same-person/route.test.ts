import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * GET /api/contacts/<id>/same-person — the hint on the contact and lead
 * screens (human-like AI plan 1b, item 2). Agents and up; the lookup is
 * always this workspace's, and the reply carries only what the hint shows.
 */
const h = vi.hoisted(() => ({
  calls: [] as Array<{ accountId: string; contactId: string }>,
  deny: false,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: (_req: unknown, role: string) => {
    if (role !== 'agent') throw new Error(`wrong role asked: ${role}`)
    if (h.deny) return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
    return Promise.resolve({ accountId: 'acc-mine', userId: 'u1', role: 'agent', db: {} })
  },
  toErrorResponse: (err: { status?: number }) => new Response(JSON.stringify({ error: 'no' }), { status: err.status ?? 500 }),
}))
vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/contacts/same-person', () => ({
  findSamePerson: async (_db: unknown, accountId: string, contactId: string) => {
    h.calls.push({ accountId, contactId })
    return [{ id: 'wa', name: 'Anu', phone: '919495043668', reasons: ['Alternate number matches'], keep: 'wa' }]
  },
}))

const { GET } = await import('./route')
const call = (id: string) => GET(new Request(`http://x/api/contacts/${id}/same-person`) as never, { params: Promise.resolve({ id }) })

beforeEach(() => {
  h.calls.length = 0
  h.deny = false
})

describe('GET same-person', () => {
  it('looks only in the signed-in workspace', async () => {
    const res = await call('00000000-0000-4000-8000-000000000001')
    expect(res.status).toBe(200)
    expect(h.calls).toEqual([{ accountId: 'acc-mine', contactId: '00000000-0000-4000-8000-000000000001' }])
    expect(await res.json()).toEqual({ matches: [{ id: 'wa', name: 'Anu', phone: '919495043668', reasons: ['Alternate number matches'], keep: 'wa' }] })
  })

  it('a viewer (or no login) is refused before any lookup', async () => {
    h.deny = true
    const res = await call('00000000-0000-4000-8000-000000000001')
    expect(res.status).toBe(403)
    expect(h.calls).toEqual([])
  })

  it('an id that is not a uuid is refused without a lookup', async () => {
    const res = await call("1' OR '1'='1")
    expect(res.status).toBe(400)
    expect(h.calls).toEqual([])
  })
})

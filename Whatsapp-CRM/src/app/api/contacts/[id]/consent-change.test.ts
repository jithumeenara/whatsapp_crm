import { beforeEach, describe, expect, it, vi } from 'vitest'

// Lead AI step 7c: a consent change on the contact page goes through staffSetConsent (recorded with who),
// and "stopped" cannot quietly go back to "unknown".
const h = vi.hoisted(() => ({
  current: 'opted_in' as string,
  changed: true,
  apiKey: null as string | null,
  dupPhone: false,
  updates: [] as Array<Record<string, unknown>>,
  consent: [] as Array<Record<string, unknown>>,
  events: [] as Array<Record<string, unknown>>,
}))
vi.mock('@/lib/audit', () => ({
  audit: (_c: unknown, e: Record<string, unknown>) => { h.events.push(e); return Promise.resolve() },
  auditCtx: () => ({}),
}))
vi.mock('@/lib/auth/account', () => ({
  requireRoleOrApiKey: () => Promise.resolve({ accountId: 'acc', userId: 'u1', role: 'agent', ...(h.apiKey ? { apiKeyId: h.apiKey } : {}) }),
  toErrorResponse: (err: unknown) => { throw err },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/broadcasts/opt-out', () => ({
  staffSetConsent: (a: Record<string, unknown>) => { h.consent.push(a); return Promise.resolve(h.changed) },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    contact: {
      findFirst: () => Promise.resolve({ id: 'k1', phone: '+919847012345', email: null, alternate_phone: null, name: 'Anu', company: null, avatar_url: null, opt_in_status: h.current, gender: null, age: null, address: null }),
      update: (a: { data: Record<string, unknown> }) => {
        if (h.dupPhone) return Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' }))
        h.updates.push(a.data); return Promise.resolve({ id: 'k1', ...a.data })
      },
    },
  },
}))

import { PATCH } from './route'

const patch = (body: unknown) =>
  PATCH(
    Object.assign(new Request('http://x/api/contacts/k1', { method: 'PATCH', body: JSON.stringify(body) }), { nextUrl: new URL('http://x/api/contacts/k1') }) as never,
    { params: Promise.resolve({ id: 'k1' }) },
  )

beforeEach(() => { h.current = 'opted_in'; h.changed = true; h.apiKey = null; h.dupPhone = false; h.updates = []; h.consent = []; h.events = [] })

describe('PATCH /api/contacts/[id], consent', () => {
  it('a change goes through staffSetConsent with the signed-in person, not in the plain update', async () => {
    const r = await patch({ name: 'Anu', opt_in_status: 'opted_out', opt_in_status_from: 'opted_in', changed_by: 'someone-else' })
    expect(r.status).toBe(200)
    expect(h.updates[0]).not.toHaveProperty('opt_in_status')
    expect(h.updates[0]).not.toHaveProperty('changed_by')
    expect(h.consent).toEqual([{ accountId: 'acc', contactId: 'k1', status: 'opted_out', from: 'opted_in', userId: 'u1', source: 'staff' }])
    expect(JSON.stringify(h.events[0])).toContain('opt_in_status')
  })

  it('the same value: nothing recorded', async () => {
    await patch({ name: 'Anu', opt_in_status: 'opted_in' })
    expect(h.consent).toEqual([])
  })

  it('known consent cannot go back to unknown', async () => {
    for (const cur of ['opted_out', 'opted_in']) {
      h.current = cur
      const r = await patch({ name: 'Anu', opt_in_status: 'unknown' })
      expect(r.status).toBe(400)
    }
    expect(h.updates).toEqual([])
    expect(h.consent).toEqual([])
  })

  it('a STOP that arrived while the page was open is never undone (409, nothing saved)', async () => {
    h.current = 'opted_out'
    const r = await patch({ name: 'Anu B', opt_in_status: 'opted_in', opt_in_status_from: 'opted_in' })
    expect(r.status).toBe(409)
    expect(h.updates).toEqual([])
    expect(h.consent).toEqual([])
  })

  it('the change lost a race (a STOP/START landed meanwhile): 409, nothing else saved, no audit', async () => {
    h.changed = false
    const r = await patch({ name: 'Anu B', opt_in_status: 'opted_out', opt_in_status_from: 'opted_in' })
    expect(r.status).toBe(409)
    expect(h.updates).toEqual([])
    expect(h.events).toEqual([])
  })

  it('an old page or an integration without opt_in_status_from cannot undo a STOP (409, nothing saved)', async () => {
    h.current = 'opted_out'
    for (const key of [null, 'key-1']) {
      h.apiKey = key
      const r = await patch({ name: 'Anu B', opt_in_status: 'opted_in' })
      expect(r.status).toBe(409)
    }
    expect(h.updates).toEqual([])
    expect(h.consent).toEqual([])
  })

  it('through an API key: recorded as an integration', async () => {
    h.apiKey = 'key-1'
    await patch({ opt_in_status: 'opted_out' })
    expect(h.consent[0]).toMatchObject({ source: 'api' })
  })

  it('stopped to opted in is allowed (they agreed again)', async () => {
    h.current = 'opted_out'
    await patch({ name: 'Anu', opt_in_status: 'opted_in', opt_in_status_from: 'opted_out' })
    expect(h.consent[0]).toMatchObject({ status: 'opted_in', from: 'opted_out' })
  })

  it('consent saved but the new phone is taken: the reply says consent was saved, and the audit records it', async () => {
    h.dupPhone = true
    const r = await patch({ phone: '+919847099999', opt_in_status: 'opted_out', opt_in_status_from: 'opted_in' })
    expect(r.status).toBe(409)
    expect((await r.json()).error).toMatch(/Consent was saved/)
    expect(JSON.stringify(h.events[0] ?? null)).toContain('opt_in_status')
    expect(JSON.stringify(h.events)).not.toContain('9847099999')
    expect(JSON.stringify(h.events)).not.toContain('9847012345')
  })

  it('only the phone is taken (no consent change): the plain message, no audit', async () => {
    h.dupPhone = true
    const r = await patch({ phone: '+919847099999' })
    expect(r.status).toBe(409)
    expect((await r.json()).error).toBe('Another contact already has this phone number.')
    expect(h.events).toEqual([])
  })

  it('an invalid value is still refused', async () => {
    const r = await patch({ name: 'Anu', opt_in_status: 'yes please' })
    expect(r.status).toBe(400)
  })
})

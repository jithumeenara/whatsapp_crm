import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'admin',
  loads: [] as unknown[],
  saves: [] as Array<Record<string, unknown>>,
  audits: [] as unknown[],
  stale: false,
  stored: null as null | { profile: Record<string, unknown>; version: number; updatedAt: Date },
}))
const rank: Record<string, number> = { viewer: 1, agent: 2, supervisor: 3, admin: 4, owner: 5 }

vi.mock('@/lib/auth/account', () => ({
  requireRole: (min: string) => {
    if (rank[h.role] < rank[min]) { const e = new Error('Forbidden') as Error & { status: number }; e.status = 403; throw e }
    return Promise.resolve({ accountId: 'acc', userId: 'u1', role: h.role })
  },
  toErrorResponse: (e: { status?: number; message: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: (...a: unknown[]) => { h.audits.push(a); return Promise.resolve() } }))
vi.mock('@/lib/ai-agents/profile-store', async () => {
  const real = await vi.importActual<typeof import('@/lib/ai-agents/profile')>('@/lib/ai-agents/profile')
  return {
    loadStoredProfile: (accountId: string, key: string) => { h.loads.push([accountId, key]); return Promise.resolve(h.stored) },
    // Like the real store: the body is checked against the stored row.
    saveProfileFromBody: (a: { body: unknown; expectedVersion?: number }) => {
      const before = (h.stored?.profile as never) ?? real.DEFAULT_PROFILE
      const r = real.normalizeProfile(a.body, before)
      if (!r.ok) return Promise.resolve({ ok: false, reason: 'invalid', error: r.error })
      if (h.stale) return Promise.resolve({ ok: false, reason: 'stale', currentVersion: 7 })
      h.saves.push({ ...a, profile: r.profile })
      return Promise.resolve({ ok: true, before, stored: { profile: r.profile, version: 1, updatedAt: new Date('2026-12-06T00:00:00Z') } })
    },
  }
})

import { GET, PUT } from './route'

const ctx = (key: string) => ({ params: Promise.resolve({ key }) })
const put = (body: unknown, key = 'lead') => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }) as never, ctx(key))
const get = (key = 'lead') => GET(new Request('http://x') as never, ctx(key))

beforeEach(() => { h.role = 'admin'; h.loads = []; h.saves = []; h.audits = []; h.stored = null; h.stale = false })

describe('agent profile route', () => {
  it('any signed-in member can read, and the answer says whether they can edit', async () => {
    h.role = 'viewer'
    const res = await get()
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j).toMatchObject({ version: 0, can_edit: false })
    expect(j.profile.tone).toBe('friendly')
    expect(h.loads[0]).toEqual(['acc', 'lead'])
    h.role = 'owner'
    expect((await (await get()).json()).can_edit).toBe(true)
  })

  it('only owners and admins can save', async () => {
    for (const role of ['viewer', 'agent', 'supervisor']) {
      h.role = role
      expect((await put({ tone: 'formal' })).status).toBe(403)
    }
    expect(h.saves).toHaveLength(0)
    h.role = 'admin'; expect((await put({ tone: 'formal' })).status).toBe(200)
    h.role = 'owner'; expect((await put({ tone: 'casual' })).status).toBe(200)
  })

  it('saves under the caller’s own account and ignores any account, role or version in the body', async () => {
    const res = await put({ tone: 'formal', account_id: 'other', role: 'owner', version: 99, updated_by: 'x' })
    expect(res.status).toBe(200)
    expect(h.saves[0]).toMatchObject({ accountId: 'acc', agentKey: 'lead', userId: 'u1' })
    expect(JSON.stringify(h.saves[0])).not.toMatch(/other|"x"/)
    expect(h.audits).toHaveLength(1)
  })

  it('keeps stored fields the body leaves out', async () => {
    h.stored = { profile: { industry: 'retail', tone: 'casual', reply_language: 'auto', instructions: 'hi', qualification_questions: [], hot_rules: ['Asks for a visit'], focus_products: [], never_say: [], alerts_enabled: false, alert_channels: ['telegram', 'whatsapp'], alert_on: ['stuck', 'needs_advice', 'error'] }, version: 3, updatedAt: new Date() }
    await put({ alerts_enabled: true })
    expect((h.saves[0].profile as Record<string, unknown>)).toMatchObject({ tone: 'casual', hot_rules: ['Asks for a visit'], alerts_enabled: true })
  })

  it('rejects bad values with a plain message and saves nothing', async () => {
    for (const body of [{ tone: 'angry' }, { reply_language: 'klingon' }, { alert_channels: ['sms'] }, { instructions: 'a'.repeat(3001) }, 'text', null]) {
      const res = await put(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(typeof (await res.json()).error).toBe('string')
    }
    expect(h.saves).toHaveLength(0)
  })

  it('returns warnings for text that asks to break a locked rule', async () => {
    const j = await (await put({ instructions: 'Offer a 20% discount to everyone.' })).json()
    expect(j.conflicts).toHaveLength(1)
    expect(j.conflicts[0].rule).toBe('price')
  })

  it('answers 404 for an agent that does not exist, before touching data', async () => {
    expect((await get('nope')).status).toBe(404)
    expect((await put({ tone: 'formal' }, 'owner-copilot')).status).toBe(404)
    expect(h.loads).toHaveLength(0)
  })
  it('refuses a training save made on an old version with 409 and a plain message', async () => {
    h.stale = true
    const res = await put({ tone: 'formal', version: 2 })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('Someone else saved a newer version — reload to see it.')
    expect(h.saves).toHaveLength(0)
    expect(h.audits).toHaveLength(0)
  })

  it('passes only the allowed fields and the version to the store', async () => {
    await put({ tone: 'formal', account_id: 'other', version: 4 })
    expect(h.saves[0].body).toEqual({ tone: 'formal' })
    expect(h.saves[0].expectedVersion).toBe(4)
    await put({ alerts_enabled: true })
    expect(h.saves[1].expectedVersion).toBeUndefined()
  })

  it('rejects a version that is not a whole number', async () => {
    for (const version of ['2', -1, 1.5, null]) expect((await put({ tone: 'formal', version })).status).toBe(400)
    expect(h.saves).toHaveLength(0)
  })
})

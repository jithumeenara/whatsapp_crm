import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The playbook setting (S4): admins only, own workspace, cleaned on the
 *  server, audited, and an honest error when migration 236 is missing. */

const h = vi.hoisted(() => ({
  role: 'admin',
  saved: [] as Array<{ account: string; settings: { enabled: boolean; preset: string | null; playbook: unknown } }>,
  audits: 0,
  column: true,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'agent') throw Object.assign(new Error('Forbidden'), { status: 403 })
    return { userId: 'u1', accountId: 'acc-1', role: h.role }
  },
  toErrorResponse: (e: { status?: number; message?: string }) => Response.json({ error: e.message }, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => { h.audits += 1 } }))
vi.mock('@/lib/ai/company-profile', () => ({
  loadCompanyProfile: async () => ({ category: 'Healthcare & Medical', section: 'Hospital' }),
  resolveCategory: (p: { category: string }) => p.category,
  resolveSection: (p: { section: string }) => p.section,
}))
vi.mock('@/lib/ai/playbook-store', () => ({
  playbookSettingsFor: async () => h.saved.at(-1)?.settings ?? { enabled: false, preset: null, playbook: null },
  setPlaybookSettings: async (account: string, settings: { enabled: boolean; preset: string | null; playbook: unknown }) => {
    if (!h.column) return false
    h.saved.push({ account, settings })
    return true
  },
}))
vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: async () => ({ id: 'cfg' }) } } }))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

describe('/api/ai-config/playbook', () => {
  it('an agent can neither read nor change it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect((await put({ enabled: true, preset: 'hospital', playbook: null })).status).toBe(403)
    expect(h.saved).toHaveLength(0)
  })

  it('GET lists the 15 presets and suggests one from the company profile', async () => {
    const body = await (await GET()).json()
    expect(body.presets).toHaveLength(15)
    expect(body.suggested).toBe('hospital')
    expect(body).toMatchObject({ enabled: false, ready: true })
  })

  it('rejects bad input', async () => {
    expect((await put('not json')).status).toBe(400)
    expect((await put([])).status).toBe(400)
    expect((await put({ enabled: 'yes' })).status).toBe(400)
    expect((await put({ enabled: true, preset: 'casino' })).status).toBe(400)
    expect((await put({ enabled: true, preset: null, playbook: null })).status).toBe(400)
    expect((await put({ enabled: false, playbook: { tone: 'only tone' } })).status).toBe(400)
    expect((await put({ enabled: true, preset: 'hospital', playbook: { goal: 'x'.repeat(40_000) } })).status).toBe(413)
    expect(h.saved).toHaveLength(0)
  })

  it("saves a cleaned copy to the caller's own workspace and audits it", async () => {
    const res = await put({
      enabled: true,
      preset: 'hospital',
      account_id: 'other',
      playbook: { goal: 'Book\nnow', find_out: ['Budget'], conversion: { action: 'booking', label: 'Book' }, role: 'owner' },
    })
    expect(res.status).toBe(200)
    expect(h.saved).toHaveLength(1)
    const { account, settings } = h.saved[0]
    expect(account).toBe('acc-1')
    expect(settings.enabled).toBe(true)
    expect(settings.preset).toBe('hospital')
    expect(settings.playbook).toMatchObject({ goal: 'Book now', find_out: [{ key: 'budget', label: 'Budget' }] })
    expect(settings.playbook).not.toHaveProperty('role')
    expect(h.audits).toBe(1)
  })

  it('switching off keeps the chosen preset', async () => {
    expect((await put({ enabled: false, preset: 'training', playbook: null })).status).toBe(200)
    expect(h.saved[0].settings).toEqual({ enabled: false, preset: 'training', playbook: null })
  })

  it('says plainly when the server lacks migration 236', async () => {
    h.column = false
    const res = await put({ enabled: true, preset: 'hospital', playbook: null })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/migration 236/)
    expect(h.audits).toBe(0)
  })
})

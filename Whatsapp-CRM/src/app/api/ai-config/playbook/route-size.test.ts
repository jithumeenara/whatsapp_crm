import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Rebuild phase 3 rows make a playbook big enough to pass the body limit
 *  yet break the 20,000-character column check (migration 236), which used
 *  to answer "needs an update". Too long must say too long. */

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

import { PUT } from './route'
import { normalizePlaybook } from '@/lib/ai/playbook'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }))
beforeEach(() => {
  h.role = 'admin'
  h.saved = []
  h.audits = 0
  h.column = true
})

const L = (c: string, n = 160) => c.repeat(n)
const big = {
  goal: L('"', 300), tone: L('"', 200),
  find_out: Array.from({ length: 8 }, (_, i) => ({ label: `${i} ${L('f', 150)}` })),
  buying_signals: Array.from({ length: 10 }, (_, i) => `${i} ${L('"', 150)}`),
  escalate_when: Array.from({ length: 8 }, (_, i) => `${i} ${L('"', 150)}`),
  avoid: Array.from({ length: 8 }, (_, i) => `${i} ${L('"', 150)}`),
  glossary: Array.from({ length: 20 }, (_, i) => ({ term: `w${i}`, meaning: L('m', 150) })),
  // Quotes are stored as two characters each.
  first_steps: Array.from({ length: 8 }, (_, i) => ({ when: `${i}${L('"', 150)}`, first: L('"'), further: L('"'), urgent: L('"') })),
}

describe('a playbook too big to store', () => {
  it('is refused as too long and nothing is saved', async () => {
    const body = JSON.stringify({ enabled: false, preset: 'hospital', playbook: big })
    expect(body.length).toBeLessThan(30_000)
    // More than the 20,000 the column allows, once cleaned.
    expect(JSON.stringify(normalizePlaybook(big)).length).toBeGreaterThan(20_000)
    const res = await put(body)
    expect(res.status).toBe(413)
    expect((await res.json()).error).toMatch(/too long/i)
    expect(h.saved).toHaveLength(0)
  })
})

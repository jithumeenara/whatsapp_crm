import { beforeEach, describe, expect, it, vi } from 'vitest'

// Comments triage routes: bulk (assign = supervisor+, only someone in this
// workspace), saved replies (shared ones only by supervisor+), settings
// (admin+, validated), and the reply lock (someone else's live lock → 409,
// and the reply route refuses to post over it).

const h = vi.hoisted(() => ({
  role: 'agent' as string,
  sql: [] as Array<{ text: string; values: unknown[] }>,
  member: true,
  lockHolder: null as string | null,
  claimWins: true,
}))

vi.mock('@/lib/auth/account', () => {
  const order = ['viewer', 'agent', 'supervisor', 'admin', 'owner']
  const check = (min: string) => {
    if (order.indexOf(h.role) < order.indexOf(min)) throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: 'acc-1', userId: '11111111-1111-1111-1111-111111111111', role: h.role }
  }
  return {
    requirePageAccess: async (_p: string, min: string) => check(min),
    requireRole: async (min: string) => check(min),
    toErrorResponse: (e: { status?: number }) => new Response('{}', { status: e?.status ?? 500 }),
  }
})
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => {} }))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('@/lib/db', () => ({
  prisma: {
    profile: { findFirst: async () => (h.member ? { user_id: '22222222-2222-2222-2222-222222222222', full_name: 'Anu' } : null) },
    $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
      const text = s.join('?')
      h.sql.push({ text, values })
      if (text.includes('SET claimed_by =') && text.includes('claimed_at <')) return h.claimWins ? 1 : 0
      return 1
    },
    $queryRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
      const text = s.join('?')
      h.sql.push({ text, values })
      if (text.includes('SELECT claimed_by')) return h.lockHolder ? [{ claimed_by: h.lockHolder }] : []
      if (text.includes('count(*)::int AS n FROM saved_replies')) return [{ n: 0 }]
      if (text.includes('INSERT INTO saved_replies')) return [{ id: 'sr-1' }]
      if (text.includes('FROM comment_settings')) return []
      return []
    },
  },
}))

import { POST as bulk } from './bulk/route'
import { POST as saveReply } from './saved-replies/route'
import { PUT as putSettings } from './settings/route'
import { PATCH as patchComment } from './[id]/route'

const req = (body: unknown, method = 'POST') => new Request('http://x', { method, body: JSON.stringify(body) })
const ID = '33333333-3333-3333-3333-333333333333'

beforeEach(() => { h.role = 'agent'; h.sql = []; h.member = true; h.lockHolder = null; h.claimWins = true })

describe('comments triage', () => {
  it('bulk done is scoped to this workspace', async () => {
    expect((await bulk(req({ ids: [ID, 'not-a-uuid'], action: 'done' }))).status).toBe(200)
    const upd = h.sql.find((q) => q.text.includes('UPDATE social_comments SET status'))!
    expect(upd.text).toContain('account_id =')
    expect(upd.values).toEqual(expect.arrayContaining(['done', 'acc-1', [ID]]))
  })

  it('bulk assign: supervisor+ only, and only to someone in this workspace', async () => {
    expect((await bulk(req({ ids: [ID], action: 'assign', user_id: '22222222-2222-2222-2222-222222222222' }))).status).toBe(403)
    h.role = 'supervisor'
    h.member = false
    expect((await bulk(req({ ids: [ID], action: 'assign', user_id: '22222222-2222-2222-2222-222222222222' }))).status).toBe(400)
    h.member = true
    expect((await bulk(req({ ids: [ID], action: 'assign', user_id: '22222222-2222-2222-2222-222222222222' }))).status).toBe(200)
  })

  it('an agent’s saved reply is always personal; a supervisor may share', async () => {
    const a = await (await saveReply(req({ title: 'Thanks', body: 'നന്ദി!' }))).json()
    expect(a.reply.personal).toBe(true)
    h.role = 'supervisor'
    const s = await (await saveReply(req({ title: 'Thanks', body: 'Thank you!' }))).json()
    expect(s.reply.personal).toBe(false)
    expect((await saveReply(req({ title: '', body: 'x' }))).status).toBe(400)
  })

  it('settings: admin+ and validated', async () => {
    expect((await putSettings(req({ sla_minutes: 60 }, 'PUT'))).status).toBe(403)
    h.role = 'admin'
    expect((await putSettings(req({ sla_minutes: 2 }, 'PUT'))).status).toBe(400)
    expect((await putSettings(req({ ai_read: 'yes' }, 'PUT'))).status).toBe(400)
    const ok = await (await putSettings(req({ sla_minutes: 60, ai_read: true }, 'PUT'))).json()
    expect(ok).toMatchObject({ sla_minutes: 60, ai_read: true, shortcuts: true })
  })

  it('the reply lock: one winner; someone else’s live lock → 409 with their name', async () => {
    expect((await patchComment(req({ claim: 'claim' }, 'PATCH'), { params: Promise.resolve({ id: ID }) })).status).toBe(200)
    h.claimWins = false
    h.lockHolder = '22222222-2222-2222-2222-222222222222'
    const res = await patchComment(req({ claim: 'claim' }, 'PATCH'), { params: Promise.resolve({ id: ID }) })
    expect(res.status).toBe(409)
    expect((await res.json()).holder_name).toBe('Anu')
  })
})

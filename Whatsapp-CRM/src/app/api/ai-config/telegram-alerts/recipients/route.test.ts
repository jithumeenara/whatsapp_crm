import { beforeEach, describe, expect, it, vi } from 'vitest'

// Settings → AI: choose who gets the handover alert on Telegram. Admins
// only; only members linked and verified on Telegram through Admin Chat
// can be chosen — never an arbitrary chat id; audited; names, no ids.

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const STRANGER = '33333333-3333-4333-8333-333333333333'

const h = vi.hoisted(() => ({ role: 'admin', chosen: [] as string[], saved: [] as Array<[string, string[]]>, audits: 0, rows: 1 }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role !== 'admin') throw Object.assign(new Error('forbidden'), { status: 403 })
    return { accountId: 'acc', userId: 'me', role: 'admin' }
  },
  toErrorResponse: (e: { status?: number }) => new Response('{}', { status: e?.status ?? 500 }),
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: async () => { h.audits++ } }))
vi.mock('@/lib/ai/telegram-alert-setting', () => ({
  telegramAlertMembers: async () => h.chosen,
  setTelegramAlertMembers: async (acc: string, ids: string[]) => { h.saved.push([acc, ids]); h.chosen = ids; return h.rows },
}))
vi.mock('@/lib/ai/staff-telegram', () => ({
  telegramAlertCandidates: async () => [
    { id: A, name: 'Anu', in_hours_now: true },
    { id: B, name: 'Biju', in_hours_now: false },
  ],
}))

import { GET, PUT } from './route'

const put = (body: unknown) => PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }))

beforeEach(() => { h.role = 'admin'; h.chosen = []; h.saved = []; h.audits = 0; h.rows = 1 })

describe('telegram alert recipients', () => {
  it('lists linked members by name, default when none chosen', async () => {
    const body = await (await GET()).json()
    expect(body.uses_default).toBe(true)
    expect(body.members).toEqual([
      { id: A, name: 'Anu', in_hours_now: true, chosen: false },
      { id: B, name: 'Biju', in_hours_now: false, chosen: false },
    ])
  })

  it('saves linked members for the caller’s own account, audited', async () => {
    const res = await put({ members: [B, B] })
    expect(res.status).toBe(200)
    expect(h.saved).toEqual([['acc', [B]]])
    expect(h.audits).toBe(1)
    const body = await res.json()
    expect(body.uses_default).toBe(false)
    expect(body.members.find((m: { id: string }) => m.id === B).chosen).toBe(true)
  })

  it('refuses anyone not linked on Telegram, and anything but a list of ids', async () => {
    expect((await put({ members: [STRANGER] })).status).toBe(400)
    expect((await put({ members: ['12345678'] })).status).toBe(400)
    expect((await put({ members: 'all' })).status).toBe(400)
    expect((await put({})).status).toBe(400)
    expect(h.saved).toEqual([])
    expect(h.audits).toBe(0)
  })

  it('says so when there is no AI config row to save into', async () => {
    h.rows = 0
    expect((await put({ members: [A] })).status).toBe(409)
    expect(h.audits).toBe(0)
  })

  it('only admins may read or change it', async () => {
    h.role = 'agent'
    expect((await GET()).status).toBe(403)
    expect((await put({ members: [A] })).status).toBe(403)
  })
})

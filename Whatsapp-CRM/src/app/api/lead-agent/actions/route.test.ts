import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ role: 'agent', mode: 'assist', leadWhere: null as Record<string, unknown> | null, actionWhere: null as Record<string, unknown> | null }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: h.role }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: h.mode }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: (a: { where: Record<string, unknown> }) => { h.leadWhere = a.where; return Promise.resolve([{ id: 'l1', title: 'Anu' }]) } },
    leadAgentAction: { findMany: (a: { where: Record<string, unknown> }) => { h.actionWhere = a.where; return Promise.resolve([{ id: 'a1', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'quiet', payload: { text: 'Hi', secret: 'x' }, created_at: new Date() }]) } },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'
const get = (qs = '') => GET(new NextRequest(`http://x/api/lead-agent/actions${qs}`))

beforeEach(() => { h.role = 'agent'; h.mode = 'assist'; h.leadWhere = null; h.actionWhere = null })

describe('lead agent actions list', () => {
  it('shows nothing while the agent is off', async () => {
    h.mode = 'off'
    expect(await (await get()).json()).toEqual({ mode: 'off', items: [] })
    expect(h.leadWhere).toBeNull()
  })
  it('is scoped to the account, and an agent only sees own or pool leads', async () => {
    await get()
    expect(h.leadWhere).toMatchObject({ account_id: 'acc', OR: [{ assigned_to: null }, { assigned_to: 'me' }] })
    expect(h.actionWhere).toMatchObject({ account_id: 'acc' })
  })
  it('an agent does not see a pool lead whose chat belongs to a colleague (the Inbox would not show it)', async () => {
    await get()
    const and = JSON.stringify((h.leadWhere as { AND?: unknown }).AND ?? null)
    expect(and).toContain('"contact_id":null')
    expect(and).toContain('"assigned_agent_id"')
    expect(and).toContain('me')
  })
  it('a supervisor sees every lead of the account', async () => {
    h.role = 'supervisor'; await get()
    expect(h.leadWhere).toEqual({ account_id: 'acc' })
  })
  it('returns only the fields the screen needs', async () => {
    const body = await (await get()).json()
    expect(Object.keys(body.items[0]).sort()).toEqual(['action', 'created_at', 'held', 'id', 'kind', 'lead_id', 'lead_title', 'reason', 'score', 'status', 'step', 'template', 'text'])
  })
  it('refuses a malformed lead id', async () => {
    expect((await get('?lead_id=1%27%20OR%201')).status).toBe(400)
  })
})

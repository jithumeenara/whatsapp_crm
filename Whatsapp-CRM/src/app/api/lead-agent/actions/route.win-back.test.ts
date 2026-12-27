import { describe, expect, it, vi } from 'vitest'

// Step 7a: the drafts list finds win-back drafts on old lost leads, within the same lead scope, and marks them.
const h = vi.hoisted(() => ({ leadCalls: [] as Array<Record<string, unknown>>, actionCalls: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'agent' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: {
      findMany: (a: { where: Record<string, unknown> }) => {
        h.leadCalls.push(a.where)
        // The first call is the win-back lookup (old lost lead), the second the usual 500 newest.
        return Promise.resolve(h.leadCalls.length === 1 ? [{ id: 'old', title: 'Lost in June' }] : [{ id: 'l1', title: 'Anu' }])
      },
    },
    leadAgentAction: {
      findMany: (a: { where: Record<string, unknown> }) => {
        h.actionCalls.push(a.where)
        if (h.actionCalls.length === 1) return Promise.resolve([{ lead_id: 'old' }])
        return Promise.resolve([{ id: 'w1', lead_id: 'old', action: 'draft_message', status: 'draft', reason: 'Lost', payload: { text: 'Hi', kind: 'text', win_back_offer_id: 'o1', win_back_reason: 'Budget Issue' }, created_at: new Date() }])
      },
    },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'

describe('win-back drafts in the drafts list', () => {
  it('found by the draft first, then checked with the same lead scope; marked with the reason', async () => {
    const j = await (await GET(new NextRequest('http://x/api/lead-agent/actions'))).json()
    expect(h.actionCalls[0]).toMatchObject({ account_id: 'acc', status: 'draft', action: 'draft_message' })
    const scoped = h.leadCalls[0]
    expect(scoped).toMatchObject({ account_id: 'acc', id: { in: ['old'] } })
    expect(JSON.stringify(scoped)).toContain('assigned_to')
    expect((h.actionCalls[1].lead_id as { in: string[] }).in).toEqual(expect.arrayContaining(['old', 'l1']))
    expect(j.items[0]).toMatchObject({ id: 'w1', lead_title: 'Lost in June', win_back: 'Budget Issue' })
  })
})

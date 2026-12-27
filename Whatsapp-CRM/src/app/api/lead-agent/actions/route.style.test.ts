import { describe, expect, it, vi } from 'vitest'

// Step 6c: the list says when a draft follows the style of replies that won sales, and nothing else new.
const h = vi.hoisted(() => ({ payload: {} as Record<string, unknown> }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc', userId: 'me', role: 'owner' }),
  assertPageAccess: () => {},
  toErrorResponse: (e: { message: string }) => Response.json({ error: e.message }, { status: 500 }),
}))
vi.mock('@/lib/lead-agent/store', () => ({ getAgentSettings: () => Promise.resolve({ mode: 'assist' }) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    lead: { findMany: () => Promise.resolve([{ id: 'l1', title: 'Anu' }]) },
    leadAgentAction: { findMany: () => Promise.resolve([{ id: 'a1', lead_id: 'l1', action: 'draft_message', status: 'draft', reason: 'quiet', payload: h.payload, created_at: new Date() }]) },
  },
}))

import { NextRequest } from 'next/server'
import { GET } from './route'
const first = async () => (await (await GET(new NextRequest('http://x/api/lead-agent/actions'))).json()).items[0]

describe('style_won on a draft', () => {
  it('a whole positive number is passed on', async () => {
    h.payload = { text: 'Hi', kind: 'text', style_won: 14 }
    expect((await first()).style_won).toBe(14)
  })
  it.each([[0], [-3], ['14'], [Number.NaN], [null]])('%s is left out', async (v) => {
    h.payload = { text: 'Hi', kind: 'text', style_won: v }
    expect(await first()).not.toHaveProperty('style_won')
  })
})

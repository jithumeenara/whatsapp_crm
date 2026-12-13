import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Bug: the Dashboard counted every lead status change as a "call attempted",
// while Reports counts lead_activities of type 'call'. Same agent, two
// different numbers. The Dashboard must use the Reports definition.

const h = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  return {
    rows: [] as Array<{ type: string; user_id: string; lead_id: string; metadata: unknown }>,
  }
})

vi.mock('@/auth', () => ({ auth: async () => null }))
vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return { ...actual, requireRole: async () => ({ accountId: 'acc', userId: 'me', role: 'supervisor' }) }
})
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: async () => 'Asia/Kolkata' }))
vi.mock('@/lib/db', () => ({
  prisma: {
    profile: { findMany: async () => [{ user_id: 'me', full_name: 'Me', account_role: 'supervisor' }] },
    lead: { groupBy: async () => [] },
    leadActivity: {
      findMany: async (args: { where: { type: string } }) => h.rows.filter((r) => r.type === args.where.type),
    },
  },
}))

import { GET } from './route'

beforeEach(() => {
  h.rows = [
    // One status change and one logged call for the same lead.
    { type: 'stage_change', user_id: 'me', lead_id: 'a', metadata: { new_status: 'visited' } },
    { type: 'stage_change', user_id: 'me', lead_id: 'b', metadata: { new_status: 'follow_up' } },
    { type: 'call', user_id: 'me', lead_id: 'a', metadata: { connected: true, outcome: 'visited' } },
    { type: 'call', user_id: 'me', lead_id: 'b', metadata: { connected: false, outcome: 'call_not_connected' } },
    { type: 'call', user_id: 'me', lead_id: 'b', metadata: { connected: true } },
  ]
})

describe('GET /api/dashboard/performance calls', () => {
  it('counts logged calls (type call) like Reports, not status changes', async () => {
    const res = await GET(new NextRequest('http://x/api/dashboard/performance?days=7'))
    const me = (await res.json()).me
    expect(me.attempted).toBe(3)
    expect(me.reached).toBe(2)
    expect(me.missed).toBe(1)
    expect(me.leadsWorked).toBe(2)
  })
})

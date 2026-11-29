import { describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'

/**
 * Bug (seen in Settings → Errors on ACSTI, 2026-11-29): an id that is not
 * a UUID made Prisma throw "Error creating UUID" and the route answered
 * 500 "Internal server error" (and logged a server error). It is simply
 * not found.
 */

vi.mock('@/lib/automations/access', () => ({
  automationsMember: async () => ({ ok: true, ctx: { userId: 'u1', accountId: 'acc', role: 'admin' } }),
}))
vi.mock('@/lib/meta/social-comments', () => ({ commentsReady: async () => true }))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/automations/steps-tree', () => ({ loadStepsTree: async () => [], replaceSteps: async () => null, cancelWaitingRuns: async () => 0 }))
vi.mock('@/lib/db', () => ({
  prisma: {
    automation: {
      findFirst: async () => {
        throw new Prisma.PrismaClientKnownRequestError('Inconsistent column data: Error creating UUID', { code: 'P2023', clientVersion: 'x' })
      },
    },
  },
}))

import { GET, PATCH } from './route'

const ctx = { params: Promise.resolve({ id: 'logs' }) }

describe('an id that is not a UUID', () => {
  it('GET answers 404, not 500', async () => {
    expect((await GET(new Request('http://x'), ctx)).status).toBe(404)
  })
  it('PATCH answers 404, not 500', async () => {
    const res = await PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify({ name: 'x' }) }), { params: Promise.resolve({ id: 'logs' }) })
    expect(res.status).toBe(404)
  })
})

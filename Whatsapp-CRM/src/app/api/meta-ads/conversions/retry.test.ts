import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  enabled: true as boolean,
  updates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  requeued: 0,
  rl: 0,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc-1', userId: 'u1', role: 'owner' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: () => Promise.resolve() }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => { h.rl += 1; return { success: true } } }))
vi.mock('@/lib/meta-ads/conversion-status', () => ({ requeueSkipped: () => Promise.resolve(h.requeued), retryableCounts: () => Promise.resolve({ failed: 0, skipped: 0 }), oldFailedCount: () => Promise.resolve(0) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    conversionSettings: { findUnique: () => Promise.resolve({ enabled: h.enabled, stage_names: null, crm_dataset_id: null }) },
    conversionEvent: {
      updateMany: (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => { h.updates.push(a); return Promise.resolve({ count: 3 }) },
      findMany: () => Promise.resolve([]),
      groupBy: () => Promise.resolve([]),
    },
  },
}))

import { PATCH } from './route'

const retry = () => PATCH(new Request('http://x/api/meta-ads/conversions', { method: 'PATCH', body: JSON.stringify({ action: 'retry' }) }) as never)

beforeEach(() => { h.enabled = true; h.updates = []; h.requeued = 0; h.rl = 0 })

describe('Retry failed', () => {
  it('while sending is switched off, nothing is put back in the queue', async () => {
    h.enabled = false
    const res = await retry()
    expect(res.status).toBe(409)
    expect(h.updates).toHaveLength(0)
    expect(h.rl).toBe(0) // a refused retry does not use up one of the three tries
  })

  it('only failed results from the last 7 days are retried, and the count includes requeued skipped ones', async () => {
    h.requeued = 2
    const res = await retry()
    expect(res.status).toBe(200)
    const where = h.updates[0].where as { account_id: string; status: string; created_at: { gte: Date } }
    expect(where.account_id).toBe('acc-1')
    expect(where.status).toBe('failed')
    const age = Date.now() - where.created_at.gte.getTime()
    expect(age).toBeGreaterThan(6.9 * 86_400_000)
    expect(age).toBeLessThan(7.1 * 86_400_000)
    expect((await res.json()).retried).toBe(5)
  })
})

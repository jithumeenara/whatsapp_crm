import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Retry button's number must equal what Retry really puts back. Both
 * sides run for real over one fake table (no mocking of the helpers).
 */

type Row = { id: string; account_id: string; status: string; created_at: Date; last_error: string | null; attempts: number }
const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ accountId: 'acc-1', userId: 'u1', role: 'owner' }),
  toErrorResponse: (e: unknown) => { throw e },
}))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: () => Promise.resolve() }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }))

const matches = (r: Record<string, unknown>, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const o = v as Record<string, unknown>
    if ('gte' in o) return (r[k] as Date) >= (o.gte as Date)
    if ('lt' in o) return (r[k] as Date) < (o.lt as Date)
    if ('in' in o) return (o.in as unknown[]).includes(r[k])
  }
  return r[k] === v
})
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: () => Promise.resolve([]),
    conversionSettings: { findUnique: () => Promise.resolve({ enabled: true, crm_dataset_id: '12345', stage_names: null }) },
    metaAdsConfig: { findUnique: () => Promise.resolve({ dataset_id: '555', access_token: 'enc' }) },
    conversionEvent: {
      count: ({ where }: { where: Record<string, unknown> }) => Promise.resolve(h.rows.filter((r) => matches(r, where)).length),
      findMany: () => Promise.resolve([]),
      groupBy: () => Promise.resolve([]),
      updateMany: ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = h.rows.filter((r) => matches(r, where))
        for (const r of hit) Object.assign(r, data)
        return Promise.resolve({ count: hit.length })
      },
    },
  },
}))

import { PATCH } from '@/app/api/meta-ads/conversions/route'
import { retryableCounts } from './conversion-status'
import { SKIP, ERR, TOO_OLD_MS } from './conversion-messages'

const ago = (ms: number) => new Date(Date.now() - ms)
let n = 0
const add = (status: string, age: number, last_error: string | null, account_id = 'acc-1') => {
  h.rows.push({ id: `r${++n}`, account_id, status, created_at: ago(age), last_error, attempts: 6 } as Row)
}

beforeEach(() => {
  h.rows = []
  const H = 3_600_000
  add('failed', H, ERR.busy)                                 // retryable
  add('failed', 7 * 86_400_000 - 30_000, ERR.busy)           // 7 days minus 30 s: too old
  add('failed', 8 * 86_400_000, ERR.busy)                    // too old
  add('skipped', H, SKIP.noWhatsappDataset)                  // fixed (dataset exists): retryable
  add('skipped', 7 * 86_400_000 - 30_000, SKIP.noWhatsappDataset) // too old
  add('skipped', H, SKIP.noClickId)                          // can never match
  add('skipped', H, SKIP.switchedOff)                        // retryable
  add('failed', H, ERR.busy, 'other-account')                // someone else's
})

const retry = () => PATCH(new Request('http://x/api/meta-ads/conversions', { method: 'PATCH', body: JSON.stringify({ action: 'retry' }) }) as never)

describe('Retry button vs Retry', () => {
  it('the count shown is exactly what Retry puts back, and the line is the same everywhere', async () => {
    expect(TOO_OLD_MS).toBe(7 * 86_400_000 - 60_000)
    const shown = await retryableCounts('acc-1')
    expect(shown).toEqual({ failed: 1, skipped: 2 })
    const res = await retry()
    expect((await res.json()).retried).toBe(shown.failed + shown.skipped)
  })

  it('a result 7 days minus 30 seconds old is neither counted nor put back, and other accounts are untouched', async () => {
    await retry()
    const edge = h.rows.filter((r) => Math.abs((Date.now() - (r.created_at as Date).getTime()) - (7 * 86_400_000 - 30_000)) < 5_000)
    expect(edge.map((r) => r.status).sort()).toEqual(['failed', 'skipped'])
    expect(h.rows.find((r) => r.account_id === 'other-account')!.status).toBe('failed')
    expect(await retryableCounts('acc-1')).toEqual({ failed: 0, skipped: 0 })
  })
})

import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Bug (review of e49d7ad, 2026-11-29): saving an automation replaces all
 * its steps with new ids. A run waiting inside a condition branch lost its
 * parent step (ON DELETE SET NULL) and resumed at the top level — running
 * steps it was never meant to run, possibly messaging a real customer.
 * Waiting runs of an automation whose steps are replaced are cancelled.
 */

const h = vi.hoisted(() => ({ calls: [] as Array<{ where: unknown; data: unknown }> }))
vi.mock('@/lib/db', () => ({
  prisma: {
    automationPendingExecution: {
      updateMany: async (a: { where: unknown; data: unknown }) => { h.calls.push(a); return { count: 3 } },
    },
  },
}))

import { cancelWaitingRuns } from './steps-tree'

describe('cancelWaitingRuns', () => {
  it('cancels only this automation\'s runs that are still waiting', async () => {
    expect(await cancelWaitingRuns('auto-1')).toBe(3)
    expect(h.calls[0]).toEqual({ where: { automation_id: 'auto-1', status: 'pending' }, data: { status: 'cancelled' } })
  })
})

describe('the edit route uses it before replacing steps', () => {
  it('PATCH /api/automations/[id] cancels waiting runs when steps are replaced', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/app/api/automations/[id]/route.ts'), 'utf8')
    const cancelAt = src.indexOf('cancelWaitingRuns(')
    const replaceAt = src.indexOf('replaceSteps(id')
    expect(cancelAt).toBeGreaterThan(-1)
    expect(cancelAt).toBeLessThan(replaceAt)
  })
})

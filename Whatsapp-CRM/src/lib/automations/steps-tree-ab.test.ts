import { beforeEach, describe, expect, it, vi } from 'vitest'

// Saving steps: one transaction (a failed insert never leaves an automation
// with no steps), an A/B split gets one seed on its first save and keeps it,
// and steps under a variant the split does not have are not stored.

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  deleted: 0,
  failInsert: false,
  committed: true,
}))

vi.mock('@/lib/db', () => {
  const automationStep = {
    deleteMany: async () => { h.deleted++; return { count: 1 } },
    createMany: async (q: { data: Array<Record<string, unknown>> }) => {
      if (h.failInsert) throw new Error('violates check constraint')
      h.rows.push(...q.data)
      return { count: q.data.length }
    },
  }
  return {
    prisma: {
      automationStep,
      $transaction: async (fn: (tx: { automationStep: typeof automationStep }) => Promise<unknown>) => {
        const before = { rows: [...h.rows], deleted: h.deleted }
        try { return await fn({ automationStep }) } catch (e) { h.rows = before.rows; h.deleted = before.deleted; h.committed = false; throw e }
      },
    },
  }
})

import { replaceSteps } from './steps-tree'

const split = (extra: Record<string, unknown> = {}) => ({
  step_type: 'ab_split' as const,
  step_config: { variants: [{ label: 'A', weight: 50 }, { label: 'B', weight: 50 }], ...extra },
  branches: {
    v0: [{ step_type: 'send_message' as const, step_config: { message: 'a' } }],
    v1: [{ step_type: 'send_message' as const, step_config: { message: 'b' } }],
    v3: [{ step_type: 'send_message' as const, step_config: { message: 'orphan' } }],
  },
})

beforeEach(() => { h.rows = []; h.deleted = 0; h.failInsert = false; h.committed = true })

describe('saving automation steps', () => {
  it('a failed insert rolls the delete back: the old steps stay', async () => {
    h.failInsert = true
    const err = await replaceSteps('auto-1', [split()] as never)
    expect(err).toMatch(/check constraint/)
    expect(h.committed).toBe(false)
    expect(h.deleted).toBe(0)
  })
  it('a split gets a seed on its first save and keeps an existing one', async () => {
    await replaceSteps('auto-1', [split()] as never)
    const first = h.rows.find((r) => r.step_type === 'ab_split')!.step_config as { seed?: string }
    expect(first.seed).toMatch(/^[0-9a-f-]{8,64}$/i)
    h.rows = []
    await replaceSteps('auto-1', [split({ seed: first.seed })] as never)
    expect((h.rows.find((r) => r.step_type === 'ab_split')!.step_config as { seed?: string }).seed).toBe(first.seed)
  })
  it('steps under a variant the split does not have are not stored', async () => {
    await replaceSteps('auto-1', [split()] as never)
    expect(h.rows.map((r) => r.branch)).toEqual([null, 'v0', 'v1'])
  })
})

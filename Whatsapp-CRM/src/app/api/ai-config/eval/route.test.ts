import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Who can see what: a run's results are read only through a run that
 * belongs to this account's AI config. Another account's run id is a 404,
 * never its results.
 */

const h = vi.hoisted(() => ({
  resultWhere: [] as unknown[],
  MINE: '11111111-1111-4111-8111-111111111111',
  THEIRS: '22222222-2222-4222-8222-222222222222',
}))
const { MINE, THEIRS } = h

vi.mock('@/lib/auth/account', () => ({
  requireRole: () => Promise.resolve({ userId: 'u1', accountId: 'acc-A', role: 'admin' }),
  toErrorResponse: (e: unknown) => {
    throw e
  },
}))
vi.mock('@/lib/ai/eval/schema', () => ({ ensureEvalColumns: () => Promise.resolve(), cleanPhrases: () => null }))
vi.mock('@/lib/ai/eval/quality-report', () => ({ qualityReport: () => Promise.resolve({}) }))
vi.mock('@/lib/ai/eval/runner', () => ({ runEvalSuite: () => Promise.resolve({}) }))
vi.mock('@/lib/ai/eval/real-questions', () => ({ realQuestions: () => Promise.resolve([]) }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ ok: true }), rateLimitResponse: () => null, RATE_LIMITS: {} }))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: () => Promise.resolve() }))
vi.mock('@/lib/db', () => {
  const runs = [
    { id: h.MINE, account_id: 'acc-A', ai_config_id: 'cfg-A', settings_snapshot: { model: 'm', metrics: { per_case: [{ case_id: 'x' }], retrieval: {} } } },
    { id: h.THEIRS, account_id: 'acc-B', ai_config_id: 'cfg-B', settings_snapshot: null },
  ]
  return {
    prisma: {
      aiConfig: { findUnique: () => Promise.resolve({ id: 'cfg-A' }) },
      aiEvalCase: { findMany: () => Promise.resolve([]) },
      aiEvalRun: {
        findMany: () => Promise.resolve(runs.filter((r) => r.ai_config_id === 'cfg-A')),
        findFirst: ({ where }: { where: { id: string; ai_config_id: string; account_id: string } }) =>
          Promise.resolve(runs.find((r) => r.id === where.id && r.ai_config_id === where.ai_config_id && r.account_id === where.account_id) ?? null),
      },
      aiEvalResult: {
        findMany: ({ where }: { where: { run_id: string } }) => {
          h.resultWhere.push(where)
          return Promise.resolve([{ id: 'r', run_id: where.run_id, reply: where.run_id === h.THEIRS ? 'SECRET OF B' : 'mine' }])
        },
      },
    },
  }
})

import { GET } from './route'

const get = (qs: string) => GET(new Request(`https://crm.example/api/ai-config/eval${qs}`))

describe('GET eval results by run id', () => {
  beforeEach(() => {
    h.resultWhere = []
  })

  it("another account's run id is a 404 and its results are never read", async () => {
    const res = await get(`?run_id=${THEIRS}`)
    expect(res.status).toBe(404)
    expect(JSON.stringify(await res.json())).not.toContain('SECRET OF B')
    expect(h.resultWhere).toEqual([])
  })

  it('a run id that is not a uuid is refused', async () => {
    expect((await get('?run_id=nope')).status).toBe(404)
  })

  it('my own run id returns its results', async () => {
    const res = await get(`?run_id=${MINE}`)
    expect(res.status).toBe(200)
    expect((await res.json()).results).toHaveLength(1)
  })

  it('per-case metrics ride only with the selected run, not the run list', async () => {
    const body = await (await get(`?run_id=${MINE}`)).json()
    const listed = body.runs.find((r: { id: string }) => r.id === MINE)
    expect(JSON.stringify(listed)).not.toContain('per_case')
    expect(JSON.stringify(body.run)).toContain('per_case')
  })
})

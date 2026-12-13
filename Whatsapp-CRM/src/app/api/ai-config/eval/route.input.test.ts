import { describe, expect, it, vi } from 'vitest'

/** Bad input to the test-case actions is a plain 400/404, never a 500. */

const h = vi.hoisted(() => ({ GOOD: '11111111-1111-4111-8111-111111111111' }))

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
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => null, RATE_LIMITS: {} }))
vi.mock('@/lib/audit', () => ({ auditCtx: () => ({}) }))
vi.mock('@/lib/audit/config-change', () => ({ auditConfigChange: () => Promise.resolve() }))
vi.mock('@/lib/db', () => {
  // Like Postgres: a uuid column refuses a value that is not a uuid.
  const uuidOnly = (id: unknown) => {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('invalid input syntax for type uuid')
  }
  return {
    prisma: {
      aiConfig: { findUnique: () => Promise.resolve({ id: 'cfg-A' }) },
      aiEvalCase: {
        updateMany: ({ where }: { where: { id: unknown } }) => {
          uuidOnly(where.id)
          return Promise.resolve({ count: 1 })
        },
        deleteMany: ({ where }: { where: { id: unknown } }) => {
          uuidOnly(where.id)
          return Promise.resolve({ count: 1 })
        },
        create: () => Promise.resolve({ id: 'new' }),
      },
    },
  }
})

import { POST } from './route'

const post = (body: unknown) => POST(new Request('https://crm.example/api/ai-config/eval', { method: 'POST', body: JSON.stringify(body) }))

describe('test-case actions refuse bad input plainly', () => {
  it('update_case with an id that is not a uuid is a 404', async () => {
    expect((await post({ action: 'update_case', id: 'nope', question: 'x' })).status).toBe(404)
    expect((await post({ action: 'update_case', id: 123, question: 'x' })).status).toBe(404)
  })

  it('delete_case with an id that is not a uuid is a 404', async () => {
    expect((await post({ action: 'delete_case', id: "1' OR 1=1" })).status).toBe(404)
  })

  it('a question that is not text is a 400, on update and on create', async () => {
    expect((await post({ action: 'update_case', id: h.GOOD, question: 42 })).status).toBe(400)
    expect((await post({ action: 'create_case', question: { a: 1 } })).status).toBe(400)
  })

  it('other text fields that are not text are a 400, never a 500', async () => {
    for (const field of ['expected', 'category', 'notes']) {
      expect((await post({ action: 'create_case', question: 'q', [field]: 5 })).status).toBe(400)
      expect((await post({ action: 'create_case', question: 'q', [field]: { a: 1 } })).status).toBe(400)
      expect((await post({ action: 'update_case', id: h.GOOD, [field]: 5 })).status).toBe(400)
    }
  })

  it('a too-long question or answer is a 400 on create and update', async () => {
    const long = 'x'.repeat(5001)
    expect((await post({ action: 'create_case', question: long })).status).toBe(400)
    expect((await post({ action: 'create_case', question: 'q', expected: long })).status).toBe(400)
    expect((await post({ action: 'update_case', id: h.GOOD, question: long })).status).toBe(400)
    expect((await post({ action: 'update_case', id: h.GOOD, notes: long })).status).toBe(400)
  })

  it('valid input still works', async () => {
    expect((await post({ action: 'update_case', id: h.GOOD, question: ' hello ' })).status).toBe(200)
    expect((await post({ action: 'delete_case', id: h.GOOD })).status).toBe(200)
  })
})

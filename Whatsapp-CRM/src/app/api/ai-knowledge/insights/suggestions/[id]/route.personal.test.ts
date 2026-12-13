import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug: approving a suggestion with a name, phone number or e-mail in the
// (edited) question or answer saved it into the shared knowledge base.
const h = vi.hoisted(() => ({
  row: { question: 'What are the fees?', answer: 'The course costs 5000.', source: 'chat_suggestion' },
  updates: 0,
  created: 0,
}))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({ accountId: 'acc', userId: 'u1', role: 'supervisor' }),
  toErrorResponse: () => new Response('boom', { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async () => [h.row],
    $executeRaw: async () => { h.updates += 1; return 1 },
  },
}))
vi.mock('@/lib/ai/knowledge-insights/qa', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/knowledge-insights/qa')>('@/lib/ai/knowledge-insights/qa')
  return { ...actual, createQaEntry: async () => { h.created += 1; return { id: 'i1', name: 'q' } } }
})

import { PATCH } from './route'

const ID = '00000000-0000-4000-8000-0000000000a1'
const call = (body: Record<string, unknown>) =>
  PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: ID }) })

beforeEach(() => { h.updates = 0; h.created = 0 })

describe('approving a suggestion with personal details', () => {
  it('refuses a phone number or e-mail in the answer and leaves the row pending', async () => {
    const res = await call({ action: 'approve', answer: 'Call Anu on 9876543210 or mail anu@example.com' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Remove names, phone numbers and e-mail addresses first.')
    expect(h.updates).toBe(0)
    expect(h.created).toBe(0)
  })

  it('refuses a phone number in the question', async () => {
    const res = await call({ action: 'approve', question: 'Is 9876543210 open today?' })
    expect(res.status).toBe(400)
    expect(h.updates).toBe(0)
  })

  it('still approves a clean one', async () => {
    const res = await call({ action: 'approve' })
    expect(res.status).toBe(201)
    expect(h.created).toBe(1)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Bug: approving an unedited suggestion failed when it held the mask
// placeholders or the business's own contact details.
const h = vi.hoisted(() => ({ row: { question: 'q', answer: 'a', source: 'chat_suggestion' }, created: 0 }))

vi.mock('@/lib/auth/account', () => ({
  requirePageAccess: async () => ({ accountId: 'acc', userId: 'u1', role: 'supervisor' }),
  toErrorResponse: () => new Response('boom', { status: 500 }),
}))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, auditCtx: () => ({}) }))
vi.mock('@/lib/db', () => ({ prisma: { $queryRaw: async () => [h.row], $executeRaw: async () => 1 } }))
vi.mock('@/lib/ai/knowledge-insights/own-contacts', () => ({
  loadOwnContacts: async () => ({ phones: ['04842345678'], emails: ['info@clinic.in'] }),
}))
vi.mock('@/lib/ai/knowledge-insights/qa', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/knowledge-insights/qa')>('@/lib/ai/knowledge-insights/qa')
  return { ...actual, createQaEntry: async () => { h.created += 1; return { id: 'i1', name: 'q' } } }
})

import { PATCH } from './route'

const ID = '00000000-0000-4000-8000-0000000000a1'
const approve = (body: Record<string, unknown> = {}) =>
  PATCH(new Request('http://x', { method: 'PATCH', body: JSON.stringify({ action: 'approve', ...body }) }), { params: Promise.resolve({ id: ID }) })

beforeEach(() => { h.created = 0 })

describe('approving with own contact details and placeholders', () => {
  it('approves an unedited suggestion with placeholders and the business phone', async () => {
    h.row = { question: 'Who can [name] call?', answer: 'Call reception at 0484 2345678 or mail info@clinic.in; [phone] on [date].', source: 'chat_suggestion' }
    expect((await approve()).status).toBe(201)
    expect(h.created).toBe(1)
  })
  it('says what it found when the phone number is not the business\'s', async () => {
    h.row = { question: 'q?', answer: 'Ring 9876543210', source: 'chat_suggestion' }
    const res = await approve()
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Remove the phone number 98xxxxx210 first.')
  })
})

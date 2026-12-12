import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * An id of 36 dashes passed the old loose `[0-9a-f-]{36}` check, reached
 * Postgres and came back as a 500. A real UUID check answers 404 first and
 * never touches the database.
 */

const h = vi.hoisted(() => ({ dbCalls: 0 }))

vi.mock('@/lib/auth/account', () => ({
  assertPageAccess: vi.fn(),
  requireRole: vi.fn(async () => ({ accountId: 'acc', userId: 'u', role: 'owner' })),
  toErrorResponse: (e: unknown) => {
    const { NextResponse } = require('next/server')
    return NextResponse.json({ error: String(e) }, { status: 500 })
  },
}))
vi.mock('@/lib/db', () => ({
  prisma: new Proxy({}, {
    get: () => new Proxy({}, {
      get: () => () => {
        h.dbCalls++
        throw new Error('invalid input syntax for type uuid')
      },
    }),
  }),
}))
vi.mock('@/lib/telegram/store', () => ({ botForAccount: vi.fn() }))
vi.mock('@/lib/telegram/api', () => ({ fileDownloadUrl: vi.fn(), TelegramApiError: class extends Error {} }))
vi.mock('@/lib/files/account-files', () => ({ attachmentHeaders: vi.fn() }))
vi.mock('@/lib/admin-chat/step-up', () => ({ requireStepUp: vi.fn(), StepUpError: class extends Error {} }))
vi.mock('@/lib/admin-chat/actions', () => ({ executeAction: vi.fn() }))
vi.mock('@/lib/admin-chat/audit', () => ({ writeAudit: vi.fn() }))
vi.mock('@/lib/admin-chat/brief-sweep', () => ({ sendToAdmin: vi.fn() }))
vi.mock('@/lib/audit/actors', () => ({ agentActionDecided: vi.fn() }))

const BAD = '-'.repeat(36)

beforeEach(() => { h.dbCalls = 0 })

function ctxFor(id: string) {
  return { params: Promise.resolve({ id, messageId: id }) }
}

describe('a malformed id is a 404, not a database error', () => {
  it('telegram media', { timeout: 60000 }, async () => {
    const { GET } = await import('./telegram/media/[messageId]/route')
    const res = await GET(new Request('http://x'), ctxFor(BAD) as never)
    expect(res.status).toBe(404)
    expect(h.dbCalls).toBe(0)
  })

  it('contact channels', { timeout: 60000 }, async () => {
    const { GET } = await import('./contacts/[id]/channels/route')
    const res = await GET(new Request('http://x'), ctxFor(BAD) as never)
    expect(res.status).toBe(404)
    expect(h.dbCalls).toBe(0)
  })

  it('contact ai-tags', { timeout: 60000 }, async () => {
    const { GET } = await import('./contacts/[id]/ai-tags/route')
    const res = await GET(new Request('http://x'), ctxFor(BAD) as never)
    expect(res.status).toBe(404)
    expect(h.dbCalls).toBe(0)
  })

  it('admin-chat action', { timeout: 60000 }, async () => {
    const { POST } = await import('./admin-chat/actions/[id]/route')
    const res = await POST(new Request('http://x', { method: 'POST', body: '{}' }), ctxFor(BAD) as never)
    expect(res.status).toBe(404)
    expect(h.dbCalls).toBe(0)
  })

  it('lead ad journey', { timeout: 60000 }, async () => {
    const { GET } = await import('./leads/[id]/ad-journey/route')
    const res = await GET(new Request('http://x') as never, ctxFor(BAD) as never)
    expect(res.status).toBe(404)
    expect(h.dbCalls).toBe(0)
  })
})

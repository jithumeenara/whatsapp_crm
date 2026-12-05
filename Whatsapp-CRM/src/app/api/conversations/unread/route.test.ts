import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Bug (reported 2026-12-05): the sidebar's unread badge did not match the
 * Inbox. It counted every conversation in the workspace — an agent saw
 * colleagues' chats in the number though their Inbox shows only their own —
 * and chats of archived ("deleted") contacts the Inbox hides. Comments had
 * no count at all. The badge now uses the Inbox's own visibility rule, adds
 * a per-channel breakdown, and counts open comments for people who can open
 * the Comments page.
 */

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  pageAccess: null as string[] | null,
  wheres: [] as unknown[],
  commentsAsked: 0,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc', userId: 'u1', role: h.role, pageAccess: h.pageAccess,
    db: {
      conversation: {
        groupBy: async (a: { where: unknown }) => {
          h.wheres.push(a.where)
          return [
            { channel: 'whatsapp', _count: { _all: 3 } },
            { channel: 'instagram', _count: { _all: 2 } },
          ]
        },
      },
    },
  }),
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}))
vi.mock('@/lib/db', () => ({
  prisma: { $queryRaw: async () => { h.commentsAsked++; return [{ n: 4 }] } },
}))

import { GET } from './route'

beforeEach(() => { h.role = 'admin'; h.pageAccess = null; h.wheres = []; h.commentsAsked = 0 })

describe('GET /api/conversations/unread', () => {
  it('counts like the Inbox: unread only, archived contacts left out, and a per-channel breakdown', async () => {
    const body = await (await GET()).json()
    expect(body.total).toBe(5)
    expect(body.by_channel).toEqual({ whatsapp: 3, instagram: 2 })
    expect(h.wheres[0]).toMatchObject({
      account_id: 'acc',
      unread_count: { gt: 0 },
      NOT: { contact: { archived_at: { not: null } } },
    })
  })
  it('an agent counts only the chats assigned to them, as their Inbox shows', async () => {
    h.role = 'agent'
    await GET()
    expect(h.wheres[0]).toMatchObject({ assigned_agent_id: 'u1' })
  })
  it('open comments are counted only for someone who can open Comments', async () => {
    expect((await (await GET()).json()).comments).toBe(4)
    // Page limits apply below admin: an agent given only the Inbox.
    h.role = 'agent'
    h.pageAccess = ['/inbox']
    expect((await (await GET()).json()).comments).toBeNull()
    expect(h.commentsAsked).toBe(1)
  })
})

/**
 * A message sent with an API key is an integration acting under its creator's
 * name, not a person typing. It was saved as a plain staff message, so the Lead
 * AI read it as a team member's own promise ("we will call you on Friday") and
 * made a follow-up for the key's creator. It is now tagged bot_source 'api'
 * right after a successful send, on every channel, so anything that looks for
 * words a person typed (bot_source IS NULL) leaves it out. A signed-in staff
 * send is not tagged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  key: null as null | { accountId: string; keyId: string; creatorUserId: string },
  session: null as null | { user: { id: string } },
  tagged: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  tagThrows: false,
}))

vi.mock('@/auth', () => ({ auth: async () => h.session }))
vi.mock('@/lib/auth/api-key', () => ({ verifyApiKey: async () => h.key }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { send: {} },
}))
vi.mock('@/lib/leads/first-response', () => ({ stampFirstResponse: async () => {} }))
vi.mock('@/lib/db', () => ({
  prisma: {
    profile: {
      findFirst: async () => ({ user_id: 'staff-1', account_id: 'acc', account_role: 'owner', is_active: true }),
      findUnique: async () => (h.session ? { account_id: 'acc', account_role: 'owner' } : null),
    },
    conversation: {
      findFirst: async ({ where }: { where: { account_id: string } }) =>
        where.account_id === 'acc' ? { id: 'c1', channel: 'website', contact: {} } : null,
    },
    message: {
      updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (h.tagThrows) throw new Error('db hiccup')
        h.tagged.push(a)
        return { count: 1 }
      },
    },
  },
}))
vi.mock('@/lib/webchat/outbound', () => ({ sendToWebsiteVisitor: async () => ({ id: 'm1' }) }))

import { POST } from './route'

const send = (headers: Record<string, string> = { authorization: `Bearer wcrm_${'a'.repeat(64)}` }) =>
  POST(
    new Request('http://x/api/whatsapp/send', {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversation_id: 'c1', message_type: 'text', content_text: 'We will call you on Friday' }),
    }),
  )

beforeEach(() => {
  h.tagged = []
  h.tagThrows = false
  h.key = { accountId: 'acc', keyId: 'k', creatorUserId: 'creator-9' }
  h.session = null
})

describe('a send made with an API key is tagged as not typed by a person', () => {
  it('the saved message gets bot_source "api", only that message, in that chat, only if untagged', async () => {
    const res = await send()
    expect(res.status).toBe(200)
    expect(h.tagged).toHaveLength(1)
    expect(h.tagged[0].where).toMatchObject({ id: 'm1', conversation_id: 'c1', bot_source: null })
    expect(h.tagged[0].data).toEqual({ bot_source: 'api' })
  })
  it('the tag failing never fails the send (the message already went out)', async () => {
    h.tagThrows = true
    expect((await send()).status).toBe(200)
  })
  it('a signed-in staff member\'s send is not tagged: a person typed it', async () => {
    h.key = null
    h.session = { user: { id: 'staff-1' } }
    expect((await send({})).status).toBe(200)
    expect(h.tagged).toEqual([])
  })
  it('a refused key tags nothing', async () => {
    h.key = null
    expect((await send()).status).toBe(401)
    expect(h.tagged).toEqual([])
  })
})

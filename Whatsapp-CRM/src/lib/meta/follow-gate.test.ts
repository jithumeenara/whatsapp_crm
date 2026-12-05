import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A tap on the follow-gate button (or a typed "SEND") in Instagram /
 * Messenger. The payload is a signed token; nothing in it is believed
 * unless the signature checks for THIS workspace, and the tap must come
 * from the person the card was sent to. Then: follows → content link;
 * not yet → "follow, then tap ✅ I followed"; re-checks stop at the cap.
 */

const ACC = '11111111-2222-4333-8444-555555555555'
const GATE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CONTACT = 'cccccccc-2222-4333-8444-555555555555'

const h = vi.hoisted(() => ({
  gate: null as Record<string, unknown> | null,
  claim: true,
  capNotice: true,
  openGate: null as Record<string, unknown> | null,
  follows: null as boolean | null,
  queries: [] as string[],
  writes: [] as string[],
  sent: [] as Array<{ url: string; body: Record<string, unknown> }>,
  profileReads: 0,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?')
      h.queries.push(sql)
      if (sql.includes('UPDATE comment_gates SET checks = checks + 1')) return h.claim && h.gate ? [{ checks: Number(h.gate.checks) + 1 }] : []
      if (sql.includes('UPDATE comment_gates SET capped_at')) return h.capNotice ? [{ id: GATE }] : []
      if (sql.includes('FROM comment_gates') && sql.includes('person_id =')) return h.openGate ? [h.openGate] : []
      if (sql.includes('FROM comment_gates WHERE id')) return h.gate ? [h.gate] : []
      if (sql.includes('FROM file_uploads')) return [{ id: 'f' }]
      return []
    },
    $executeRaw: async (strings: TemplateStringsArray) => { h.writes.push(strings.join('?')); return 1 },
    message: { create: async () => ({ id: 'm' }) },
    conversation: { update: async () => ({}) },
  },
}))
vi.mock('@/lib/socket', () => ({ emitToAccount: () => {} }))
vi.mock('./social-profile', () => ({ readFollowsBusiness: async () => { h.profileReads++; return h.follows } }))
vi.mock('./social-comments', () => ({
  channelAuth: async () => ({ token: 'IGAAtoken', igAccountId: null, pageId: null }),
  loadComment: async () => null,
  automatedPrivateReplyMessage: async () => ({ ok: false, error: 'not used here' }),
}))
vi.mock('./social-messaging', async (orig) => ({
  ...(await orig<typeof import('./social-messaging')>()),
  loadSocialTarget: async () => ({ channel: 'instagram', token: 'IGAAtoken', url: 'https://graph.instagram.com/v27.0/me/messages', recipientId: '24680', igAccountId: null, pageId: null }),
}))

import { handleGateInbound } from './follow-gate'
import { signGatePayload } from './follow-gate-token'

const config = {
  card_text: 'Tap below for the brochure', content: { kind: 'link', url: 'https://example.com/b.pdf' }, require_follow: true,
}
const tap = (payload: string | null, over: Record<string, unknown> = {}) => handleGateInbound({
  accountId: ACC, channel: 'instagram', senderId: '24680', contactId: CONTACT, conversationId: 'conv-1', payload, text: null, ...over,
} as Parameters<typeof handleGateInbound>[0])

beforeAll(() => {
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-follow-gate'
  process.env.NEXT_PUBLIC_APP_URL = 'https://crm.example'
})
beforeEach(() => {
  h.gate = { id: GATE, account_id: ACC, automation_id: null, channel: 'instagram', comment_id: '1789', post_id: '555', from_id: '24680', person_id: '24680', config, status: 'pending', checks: 0, capped_at: null }
  h.claim = true; h.capNotice = true; h.openGate = null; h.follows = null
  h.queries = []; h.writes = []; h.sent = []; h.profileReads = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    h.sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return new Response(JSON.stringify({ message_id: 'mid.1', recipient_id: '24680' }), { status: 200 })
  }))
})

const sentText = () => JSON.stringify(h.sent.map((s) => s.body))

describe('postback routing', () => {
  it('a forged payload is swallowed: nothing read, nothing sent, nothing written', async () => {
    const forged = signGatePayload(ACC, GATE, 'tap').slice(0, -2) + 'xx'
    const r = await tap(forged)
    expect(r.handled).toBe(true)
    expect(h.sent).toHaveLength(0)
    expect(h.writes).toHaveLength(0)
    expect(h.queries).toHaveLength(0)
  })
  it("another workspace's token is refused the same way", async () => {
    const r = await tap(signGatePayload('99999999-2222-4333-8444-555555555555', GATE, 'tap'))
    expect(r.handled).toBe(true)
    expect(h.sent).toHaveLength(0)
  })
  it('a valid token tapped by someone else (forwarded card) sends nothing', async () => {
    const r = await tap(signGatePayload(ACC, GATE, 'tap'), { senderId: '99999' })
    expect(r.handled).toBe(true)
    expect(h.sent).toHaveLength(0)
  })
  it('an ordinary chatbot button payload is not ours', async () => {
    expect((await tap('BTN_PRICING')).handled).toBe(false)
  })
})

describe('gate state machine through the webhook', () => {
  it('follows → one message with the /dl/ link; follower recorded', async () => {
    h.follows = true
    const r = await tap(signGatePayload(ACC, GATE, 'tap'))
    expect(r.outcome).toBe('delivered')
    expect(h.sent).toHaveLength(1)
    expect(sentText()).toMatch(/https:\/\/crm\.example\/dl\/[A-Za-z0-9_-]{43}/)
    expect(sentText()).not.toContain('example.com/b.pdf') // the real URL is never sent
    expect(h.writes.some((w) => w.includes('INSERT INTO gate_links'))).toBe(true)
    expect(h.writes.some((w) => w.includes('follow_gate_verifications'))).toBe(true)
  })
  it('not following → the re-check button, no link', async () => {
    h.follows = false
    const r = await tap(signGatePayload(ACC, GATE, 'tap'))
    expect(r.outcome).toBe('ask_follow')
    expect(sentText()).toContain('✅ I followed')
    expect(sentText()).not.toContain('/dl/')
    expect(h.writes.some((w) => w.includes('INSERT INTO gate_links'))).toBe(false)
  })
  it('not → recheck → follows: delivers on the re-check, reading Meta fresh each time', async () => {
    h.follows = false
    await tap(signGatePayload(ACC, GATE, 'tap'))
    h.follows = true
    h.gate!.checks = 1
    const r = await tap(signGatePayload(ACC, GATE, 'recheck'))
    expect(r.outcome).toBe('delivered')
    expect(h.profileReads).toBe(2)
  })
  it('past the re-check cap: one short notice, then silence', async () => {
    h.claim = false; h.gate!.checks = 10
    expect((await tap(signGatePayload(ACC, GATE, 'recheck'))).outcome).toBe('capped')
    expect(h.sent).toHaveLength(1)
    h.capNotice = false; h.sent = []
    await tap(signGatePayload(ACC, GATE, 'recheck'))
    expect(h.sent).toHaveLength(0)
  })
  it('typed "SEND" finds this person\'s open gate (looked up by sender, never by payload)', async () => {
    h.follows = true; h.openGate = { id: GATE }
    const r = await tap(null, { text: 'send' })
    expect(r.outcome).toBe('delivered')
    expect(h.queries.some((q) => q.includes('person_id ='))).toBe(true)
  })
  it('ordinary text is not taken over', async () => {
    expect((await tap(null, { text: 'what is the fee?' })).handled).toBe(false)
  })
})

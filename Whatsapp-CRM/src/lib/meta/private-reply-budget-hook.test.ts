import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The viral-reel guard inside automatedPrivateReply: every automatic private
 * reply takes one unit of this hour's budget; with none left it is queued
 * (not sent, not refused); a refusal before Meta gives the unit back; the
 * queue's own drain (skipBudget) never takes a second unit.
 */

const ACC = '0aaaaaaa-2222-4333-8444-555555555555'
const ID = '11111111-2222-4333-8444-555555555555'
const USER = '99999999-2222-4333-8444-555555555555'
const h = vi.hoisted(() => ({
  budget: true,
  takes: 0,
  refunds: 0,
  queued: [] as Array<Record<string, unknown>>,
  claim: 1,
  sends: 0,
}))

vi.mock('@/lib/whatsapp/encryption', () => ({ openStoredSecret: (v: string | null) => v }))
vi.mock('@/lib/meta/private-reply-queue', () => ({
  takePrivateReplyBudget: async () => { h.takes++; return h.budget },
  refundPrivateReplyBudget: async () => { h.refunds++ },
  enqueuePrivateReply: async (q: Record<string, unknown>) => { h.queued.push(q); return { ok: true, queued: true, id: 'q-1', priority: 3 } },
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?')
      if (sql.includes('FROM social_comments WHERE id')) return values.includes(ACC) ? [{ id: ID, channel: 'facebook', comment_id: '77_1001', from_id: '4455', from_name: 'Asha', commented_at: new Date(), private_reply_at: null, deleted_at: null, is_hidden: false }] : []
      if (sql.includes('FROM facebook_config')) return [{ access_token: 'EAApage', instagram_account_id: null, page_id: '1029' }]
      return []
    },
    $executeRaw: async (strings: TemplateStringsArray) => (strings.join('?').includes('private_reply_at = now()') ? h.claim : 1),
    profile: { findFirst: async () => ({ user_id: 'owner' }) },
    contact: { findFirst: async () => null, create: async () => ({ id: 'contact-9' }) },
    conversation: { findFirst: async () => null, create: async () => ({ id: 'conv-9' }), update: async () => ({}) },
    message: { create: async () => ({ id: 'm' }) },
  },
}))

import { automatedPrivateReply } from './social-comments'

const run = (skipBudget = false) => automatedPrivateReply({ accountId: ACC, socialCommentId: ID, text: 'Details here', userId: USER, skipBudget })

beforeEach(() => {
  h.budget = true; h.takes = 0; h.refunds = 0; h.queued = []; h.claim = 1; h.sends = 0
  vi.stubGlobal('fetch', vi.fn(async () => { h.sends++; return new Response(JSON.stringify({ recipient_id: '24680', message_id: 'm_1' }), { status: 200 }) }))
})

describe('private reply budget hook', () => {
  it('budget left: one unit taken, sent', async () => {
    expect((await run()).ok).toBe(true)
    expect(h.takes).toBe(1)
    expect(h.sends).toBe(1)
  })
  it('no budget left this hour: queued for later, nothing sent to Meta', async () => {
    h.budget = false
    expect(await run()).toEqual({ ok: false, error: 'queued' })
    expect(h.sends).toBe(0)
    expect(h.queued[0]).toMatchObject({ accountId: ACC, channel: 'facebook', commentId: ID, text: 'Details here', userId: USER })
  })
  it('already answered (claim taken): the unit is given back', async () => {
    h.claim = 0
    expect((await run()).ok).toBe(false)
    expect(h.refunds).toBe(1)
    expect(h.sends).toBe(0)
  })
  it('the drain (skipBudget) never takes a second unit', async () => {
    expect((await run(true)).ok).toBe(true)
    expect(h.takes).toBe(0)
    expect(h.sends).toBe(1)
  })
})

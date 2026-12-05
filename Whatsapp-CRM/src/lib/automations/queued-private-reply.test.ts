import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A comment automation's private reply that Meta's hourly allowance parked
 * in the queue (error 'queued') is "will be sent later", not a failure:
 * the run's log must say success, not failed.
 */
const h = vi.hoisted(() => ({ reply: { ok: false, error: 'queued' } as { ok: boolean; error?: string }, logs: [] as Record<string, unknown>[] }))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: async () => ({ id: 'c1' }), findUnique: async () => ({ id: 'c1' }) },
    automation: {
      findMany: async () => [{ id: 'a1', account_id: 'acc', user_id: 'u1', trigger_type: 'comment_keyword_match', trigger_config: { keywords: ['guide'], match_type: 'contains' }, is_active: true }],
      findUnique: async () => null, update: async () => ({}),
    },
    automationStep: { findMany: async () => [{ id: 's1', automation_id: 'a1', step_type: 'send_message', position: 0, parent_step_id: null, step_config: { text: 'hi' } }] },
    automationLog: {
      create: async () => ({ id: 'log1' }),
      findUnique: async () => ({ steps_executed: [], status: 'success' }),
      update: async (a: { data: Record<string, unknown> }) => { h.logs.push(a.data); return {} },
    },
    automationPendingExecution: { create: async () => ({}), update: async () => ({}) },
    conversation: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
  },
}))
vi.mock('./meta-send', () => ({ engineSendText: vi.fn(), engineSendTemplate: vi.fn(), engineSendCatalogItem: vi.fn() }))
vi.mock('@/lib/leads/create-from-automation', () => ({}))
vi.mock('@/lib/meta/social-comments', () => ({ automatedPrivateReply: async () => h.reply }))

import { runAutomationsForTrigger } from './engine'

beforeEach(() => { h.logs = [] })

const run = () => runAutomationsForTrigger({
  accountId: 'acc', triggerType: 'comment_keyword_match', contactId: undefined,
  context: { message_text: 'guide please', vars: { social_comment_id: 'sc1', comment_id: 'x' } },
} as Parameters<typeof runAutomationsForTrigger>[0])

describe('private reply result "queued"', () => {
  it('is logged as success, with a "sent later" note', async () => {
    h.reply = { ok: false, error: 'queued' }
    await run()
    const text = JSON.stringify(h.logs)
    expect(text).toContain('will be sent later')
    expect(text).not.toContain('"failed"')
  })
  it('a real refusal is still a failure', async () => {
    h.reply = { ok: false, error: 'channel not connected' }
    await run()
    expect(JSON.stringify(h.logs)).toContain('failed')
  })
})

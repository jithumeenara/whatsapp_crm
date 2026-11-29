import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Bug (automation inventory, 2026-11-29): the "Conversation assigned"
 * trigger could be chosen in the builder but nothing in the app ever fired
 * it — automations on it never ran. Every place a person or the system
 * gives a chat to someone now fires it (not the automation's own assign
 * step, which would loop).
 */

const h = vi.hoisted(() => ({ dispatched: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/db', () => ({
  prisma: { conversation: { findFirst: async () => ({ contact_id: 'contact-1' }) } },
}))
vi.mock('./engine', () => ({
  runAutomationsForTrigger: async (input: Record<string, unknown>) => { h.dispatched.push(input); return { matched: 1 } },
}))

import { onConversationAssigned } from './assignment-trigger'

beforeEach(() => { h.dispatched = [] })

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('onConversationAssigned', () => {
  it('fires conversation_assigned with the chat, contact and new owner', async () => {
    onConversationAssigned({ accountId: 'acc', conversationId: 'conv-1', agentId: 'agent-2', previousAgentId: 'agent-1' })
    await flush(); await flush()
    expect(h.dispatched).toEqual([
      { accountId: 'acc', triggerType: 'conversation_assigned', contactId: 'contact-1', context: { conversation_id: 'conv-1', vars: { agent_id: 'agent-2' } } },
    ])
  })
  it('unassigning, or "assigning" to the same person, fires nothing', async () => {
    onConversationAssigned({ accountId: 'acc', conversationId: 'conv-1', agentId: null })
    onConversationAssigned({ accountId: 'acc', conversationId: 'conv-1', agentId: 'a', previousAgentId: 'a' })
    await flush(); await flush()
    expect(h.dispatched).toEqual([])
  })
})

describe('every place that gives a chat to someone fires it', () => {
  const ROOT = path.join(process.cwd(), 'src')
  const SITES = [
    'app/api/conversations/[id]/assign/route.ts',
    'lib/agents/run-offer.ts',
    'lib/leads/claim.ts',
    'lib/whatsapp/number-settings.ts',
    'app/api/leads/[id]/route.ts',
    'app/api/leads/bulk/route.ts',
    'lib/admin-chat/actions.ts',
  ]
  it.each(SITES)('%s calls onConversationAssigned', (rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    expect(src).toContain('onConversationAssigned(')
  })
})

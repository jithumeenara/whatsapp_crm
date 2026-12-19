import { beforeEach, describe, expect, it, vi } from 'vitest'

// S2: the background memory update. The model is never trusted: what it
// returns goes through normalizeMemory, and it only runs for this account's
// own conversation, only when memory is switched on.

const h = vi.hoisted(() => ({
  mode: 'observe' as string,
  conversation: { id: 'c1' } as { id: string } | null,
  messages: [] as Array<{ sender_type: string; content_text: string; created_at: Date }>,
  stored: null as unknown,
  modelText: '{}',
  prompts: [] as string[],
  saved: [] as unknown[],
  convWhere: [] as unknown[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    conversation: {
      findFirst: vi.fn(async (q: { where: unknown }) => {
        h.convWhere.push(q.where)
        return h.conversation
      }),
    },
    aiConfig: { findUnique: vi.fn(async () => ({ provider_keys: { gemini: { api_key: 'enc' } } })) },
    message: { findMany: vi.fn(async () => [...h.messages].reverse()) },
  },
}))
vi.mock('./providers/registry', () => ({ geminiCredentials: () => ({ apiKey: 'k', model: null }) }))
vi.mock('./usage', () => ({ recordAiUsage: vi.fn(), tokensFromGemini: () => null }))
vi.mock('./genai', async (orig) => ({
  ...(await orig<typeof import('./genai')>()),
  geminiGenerate: vi.fn(async (a: { contents: string }) => {
    h.prompts.push(a.contents)
    return { text: h.modelText, usageMetadata: undefined }
  }),
}))
vi.mock('./conversation-memory-store', () => ({
  memorySettingsFor: vi.fn(async () => ({ mode: h.mode })),
  loadMemory: vi.fn(async () => (h.stored ? { memory: h.stored, updatedAt: new Date() } : null)),
  saveMemory: vi.fn(async (a: unknown) => {
    h.saved.push(a)
  }),
}))

import { refreshConversationMemory } from './conversation-memory-update'

const t = (min: number) => new Date(Date.UTC(2026, 11, 19, 14, min))

beforeEach(() => {
  h.mode = 'observe'
  h.conversation = { id: 'c1' }
  h.stored = null
  h.prompts = []
  h.saved = []
  h.convWhere = []
  h.messages = [
    { sender_type: 'customer', content_text: 'Hi, I want a driving licence course', created_at: t(1) },
    { sender_type: 'bot', content_text: 'Sure! Which licence — two-wheeler or car? And your name?', created_at: t(2) },
    { sender_type: 'customer', content_text: 'Car. Name is Anu, aadhaar 2345 6789 0123', created_at: t(3) },
  ]
  h.modelText = JSON.stringify({
    want: 'car driving course',
    facts: [
      { key: 'licence_type', value: 'car', evidence: 'Car.' },
      { key: 'name', value: 'Anu', evidence: 'Name is Anu' },
      { key: 'budget', value: '10000', evidence: 'my budget is 10000' },
    ],
    asked: ['licence type', 'name'],
    shown: [],
    objections: [],
    open_action: null,
    summary: 'Wants a car course.',
  })
})

describe('refreshConversationMemory', () => {
  it('does nothing while memory is off', async () => {
    h.mode = 'off'
    expect(await refreshConversationMemory({ accountId: 'a1', conversationId: 'c1' })).toBe('off')
    expect(h.prompts).toEqual([])
  })

  it("never reads or writes another account's conversation", async () => {
    h.conversation = null
    expect(await refreshConversationMemory({ accountId: 'a1', conversationId: 'c-other' })).toBe('failed')
    expect(h.convWhere[0]).toEqual({ id: 'c-other', account_id: 'a1' })
    expect(h.prompts).toEqual([])
    expect(h.saved).toEqual([])
  })

  it('keeps only facts the customer said, and saves with the newest message time', async () => {
    expect(await refreshConversationMemory({ accountId: 'a1', conversationId: 'c1' })).toBe('saved')
    const saved = h.saved[0] as { accountId: string; memory: { facts: Array<{ key: string }> }; lastMessageAt: Date }
    expect(saved.accountId).toBe('a1')
    expect(saved.memory.facts.map((f) => f.key)).toEqual(['licence_type', 'name'])
    expect(saved.lastMessageAt).toEqual(t(3))
  })

  it('masks ID numbers before the model sees the chat, and fences the chat', async () => {
    await refreshConversationMemory({ accountId: 'a1', conversationId: 'c1' })
    expect(h.prompts[0]).not.toContain('6789 0123')
    expect(h.prompts[0]).toMatch(/<<<CUSTOMER-[0-9a-f]+/)
  })

  it('a reply the model garbles saves nothing', async () => {
    h.modelText = 'not json'
    expect(await refreshConversationMemory({ accountId: 'a1', conversationId: 'c1' })).toBe('failed')
    expect(h.saved).toEqual([])
  })
})

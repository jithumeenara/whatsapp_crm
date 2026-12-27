import { beforeEach, describe, expect, it, vi } from 'vitest'

// Step 6c: the draft prompt carries the replies that won sales here; the result says so.
const h = vi.hoisted(() => ({
  style: null as Record<string, unknown> | null,
  styleArgs: [] as unknown[],
  prompts: [] as string[],
  reply: '{"score":"warm","reason":"Asked about the course.","language":"English","draft":"Would a short visit suit you?"}',
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    contact: { findFirst: () => Promise.resolve({ name: 'Anu Menon', phone: null }) },
    aiConfig: { findUnique: () => Promise.resolve({ temperature: 0.7, max_tokens: 500 }) },
    $executeRaw: () => Promise.resolve(1),
  },
}))
vi.mock('./best-style', async (orig) => ({
  ...(await orig<typeof import('./best-style')>()),
  loadBestStyle: (a: unknown) => { h.styleArgs.push(a); return Promise.resolve(h.style) },
}))
vi.mock('@/lib/ai-agents/profile-store', () => ({ loadProfile: () => Promise.resolve(null) }))
vi.mock('@/lib/ai/human-date', () => ({ businessTimezone: () => Promise.resolve('Asia/Kolkata') }))
vi.mock('@/lib/ai/team-hours', () => ({ teamHoursNow: () => Promise.resolve({ open: true, hours: null, back: null }) }))
vi.mock('@/lib/ai/accuracy-rules', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai/accuracy-rules')>()),
  accuracyPromptBlock: () => 'LOCKED RULES',
  accuracyRulesFor: async () => (await orig<typeof import('@/lib/ai/accuracy-rules')>()).DEFAULT_ACCURACY_RULES,
}))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: false }) }))
vi.mock('@/lib/ai/lead-summary', () => ({ buildSummaryTranscript: () => ({ used: 1, text: 'customer: tell me about the course' }) }))
vi.mock('@/lib/ai/providers/registry', () => ({
  generateAiReplyWithFallback: (_c: unknown, system: string) => { h.prompts.push(system); return Promise.resolve({ reply: h.reply, usage: {} }) },
}))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: () => Promise.resolve() }))
vi.mock('@/lib/agents/assign', () => ({ chooseAssignee: () => Promise.resolve(null), recordAssignment: () => Promise.resolve() }))
vi.mock('@/lib/leads/claim', () => ({ claimIfUnassigned: () => Promise.resolve(true) }))
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: () => Promise.resolve({}), engineSendTemplate: () => Promise.resolve({}) }))

import { buildDeps } from './deps'

const lead = {
  id: 'l1', account_id: 'acc', user_id: 'creator', title: 'Course enquiry', status: 'new', score: 'warm', assigned_to: 'owner1',
  contact_id: 'ct1', updated_at: new Date('2026-12-01T00:00:00Z'), converted_at: null, lost_at: null, source: 'instagram', notes: null,
}
const NOW = new Date('2026-12-27T10:00:00Z')
const chat = { conversationId: 'cv1', channel: 'instagram' as const, customerMessages: 3, lastSender: 'customer' as const, lastAt: null, lastCustomerAt: NOW, humanActiveRecently: false, rows: [] }
const settings = { mode: 'assist' as const, dailyCap: 50, template: 'follow_up', templateLanguage: 'en' }
const build = () => buildDeps({ lead, settings, mode: 'assist', now: NOW, tz: 'Asia/Kolkata', chat } as never)

beforeEach(() => { h.style = null; h.styleArgs = []; h.prompts = [] })

describe('drafts in the winning style', () => {
  it('a draft: the examples are in the prompt and the result names the won sales; read for this account, channel and source', async () => {
    h.style = { won: 14, words: 17, sentences: 1, endsWithQuestion: true, usesName: true, emoji: 'none' }
    const a = await (await build()).assess(true)
    expect(a).toMatchObject({ draft: 'Would a short visit suit you?', styleWon: 14 })
    expect(h.prompts[0]).toContain('measured from 14 won chats): about 17 words in one sentence')
    expect(h.styleArgs[0]).toEqual({ accountId: 'acc', channel: 'instagram', source: 'instagram', now: NOW })
  })
  it('only a rating (no draft): the style is not even read', async () => {
    h.style = { won: 14, words: 17, sentences: 1, endsWithQuestion: true, usesName: true, emoji: 'none' }
    const a = await (await build()).assess(false)
    expect(a).not.toHaveProperty('styleWon')
    expect(h.styleArgs).toHaveLength(0)
    expect(h.prompts[0]).not.toContain('won chats')
  })
  it('nothing learned yet: the prompt is as before and nothing is claimed', async () => {
    const a = await (await build()).assess(true)
    expect(a).not.toHaveProperty('styleWon')
    expect(h.prompts[0]).not.toContain('ended in a sale')
  })
})

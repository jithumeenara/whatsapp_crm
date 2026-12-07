import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ over: false, config: {} as Record<string, unknown> | null, reply: '', calls: 0, usage: [] as Array<Record<string, unknown>>, throws: false }))

vi.mock('@/lib/db', () => ({ prisma: { aiConfig: { findUnique: () => Promise.resolve(h.config) } } }))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: () => Promise.resolve({ over: h.over }) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: (a: Record<string, unknown>) => { h.usage.push(a); return Promise.resolve() } }))
vi.mock('@/lib/ai/providers/registry', () => ({
  generateAiReplyWithFallback: () => {
    h.calls++
    if (h.throws) return Promise.reject(new Error('provider down'))
    return Promise.resolve({ reply: h.reply, usedProvider: 'gemini', usedModel: 'm', usage: { input: 1, output: 1 } })
  },
}))

import { classifyEnquiry, lastCustomerLines, parseVerdict } from './ai-calls'

const rows = [
  { sender_type: 'customer', content_text: 'Hi, what is the fee for the course?', created_at: '2026-12-07T09:00:00Z' },
  { sender_type: 'agent', content_text: 'Let me check', created_at: '2026-12-07T09:01:00Z' },
]

beforeEach(() => { h.over = false; h.config = { temperature: 0.7, max_tokens: 500 }; h.reply = ''; h.calls = 0; h.usage = []; h.throws = false })

describe('parseVerdict', () => {
  it('reads a clean answer and clamps the confidence', () => {
    expect(parseVerdict('{"is_enquiry":"yes","confidence":88,"why":"asks the fee"}')).toEqual({ isEnquiry: 'yes', confidence: 88, why: 'asks the fee' })
    expect(parseVerdict('{"is_enquiry":"no","confidence":400,"why":""}')?.confidence).toBe(100)
  })
  it('finds the JSON inside extra words and refuses anything unreadable', () => {
    expect(parseVerdict('Sure: {"is_enquiry":"UNSURE","confidence":"40","why":"short"} done')?.isEnquiry).toBe('unsure')
    expect(parseVerdict('')).toBeNull()
    expect(parseVerdict('no json')).toBeNull()
    expect(parseVerdict('{"is_enquiry":"maybe","confidence":50}')).toBeNull()
    expect(parseVerdict('{"is_enquiry":"yes","confidence":"lots"}')).toBeNull()
    expect(parseVerdict('{broken')).toBeNull()
  })
})

describe('lastCustomerLines', () => {
  it('takes the last customer lines, oldest first, and never an empty list crash', () => {
    expect(lastCustomerLines([])).toEqual([])
    const r = [1, 2, 3, 4].map((i) => ({ sender_type: 'customer', content_text: `msg ${i}`, created_at: `2026-12-07T09:0${i}:00Z` }))
    expect(lastCustomerLines([...r, { sender_type: 'agent', content_text: 'ours', created_at: '2026-12-07T09:09:00Z' }])).toEqual(['msg 2', 'msg 3', 'msg 4'])
  })
  it('masks phone numbers and skips deleted messages', () => {
    const out = lastCustomerLines([
      { sender_type: 'customer', content_text: 'call me on 9876543210 please', created_at: '2026-12-07T09:00:00Z' },
      { sender_type: 'customer', content_text: 'deleted one', created_at: '2026-12-07T09:01:00Z', deleted_at: '2026-12-07T09:02:00Z' },
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).not.toMatch(/9876543210/)
  })
})

describe('classifyEnquiry', () => {
  it('makes one call and records the usage under lead_agent', async () => {
    h.reply = '{"is_enquiry":"yes","confidence":90,"why":"fee question"}'
    const r = await classifyEnquiry({ accountId: 'acc', rows, conversationId: 'cv1', now: new Date() })
    expect(r).toMatchObject({ ok: true, value: { isEnquiry: 'yes', confidence: 90 } })
    expect(h.calls).toBe(1)
    expect(h.usage[0]).toMatchObject({ accountId: 'acc', feature: 'lead_agent', conversationId: 'cv1' })
  })
  it('over the AI budget: no call is made', async () => {
    h.over = true
    expect(await classifyEnquiry({ accountId: 'acc', rows, conversationId: 'cv1', now: new Date() })).toEqual({ ok: false, reason: 'budget' })
    expect(h.calls).toBe(0)
  })
  it('no AI set up, an empty chat, a failed provider and an unreadable answer are each a plain failure', async () => {
    h.config = null
    expect(await classifyEnquiry({ accountId: 'acc', rows, conversationId: 'c', now: new Date() })).toEqual({ ok: false, reason: 'no_ai' })
    h.config = { temperature: 1, max_tokens: 100 }
    expect(await classifyEnquiry({ accountId: 'acc', rows: [], conversationId: 'c', now: new Date() })).toEqual({ ok: false, reason: 'empty' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.throws = true
    expect(await classifyEnquiry({ accountId: 'acc', rows, conversationId: 'c', now: new Date() })).toEqual({ ok: false, reason: 'failed' })
    h.throws = false; h.reply = 'garbage'
    expect(await classifyEnquiry({ accountId: 'acc', rows, conversationId: 'c', now: new Date() })).toEqual({ ok: false, reason: 'failed' })
    spy.mockRestore()
  })
})

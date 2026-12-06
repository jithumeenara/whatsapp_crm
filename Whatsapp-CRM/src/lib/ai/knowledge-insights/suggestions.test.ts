import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  candidates: [] as Array<{ id: string }>,
  rows: [] as unknown[],
  inserts: [] as Array<{ sql: string; values: unknown[] }>,
  reply: '[]',
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    aiConfig: { findUnique: async () => ({ id: 'cfg', temperature: 0.5, max_tokens: 100 }) },
    $queryRaw: async (q: { sql: string }) => (/FROM conversations c/.test(q.sql) && /SELECT c\.id/.test(q.sql) ? h.candidates : h.rows),
    $executeRaw: async (q: { sql: string; values: unknown[] }) => { h.inserts.push(q); return 1 },
  },
}))
vi.mock('@/lib/ai/budget', () => ({ aiBudgetState: async () => ({ over: false }) }))
vi.mock('@/lib/ai/usage', () => ({ recordAiUsage: async () => {} }))
vi.mock('@/lib/ai/providers/registry', () => ({
  generateAiReplyWithFallback: async () => ({ reply: h.reply, usedProvider: 'gemini', usedModel: 'm', usage: undefined }),
}))

import { findSuggestions, MAX_CHATS, parseDrafts, splitCandidates } from './suggestions'

const pairOf = (id: string) => ({ conversationId: id, question: 'q', reply: 'r', names: [] as string[] })

describe('splitCandidates', () => {
  it('dismisses only chats with no usable question and reply', () => {
    const r = splitCandidates(['a', 'b', 'c'], [pairOf('a')])
    expect(r.dismiss).toEqual(['b', 'c'])
    expect(r.pairs.map((p) => p.conversationId)).toEqual(['a'])
  })

  it('leaves a chat that has a pair but is past the cap for the next run', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `c${i}`)
    const r = splitCandidates(ids, ids.map(pairOf), 12)
    expect(r.pairs).toHaveLength(12)
    expect(r.dismiss).toEqual([]) // c12..c14 were not read, so they are not dismissed
  })

  it('reads the newest chats first (candidate order), whatever order the pairs came in', () => {
    const r = splitCandidates(['new', 'mid', 'old'], [pairOf('old'), pairOf('new'), pairOf('mid')], 2)
    expect(r.pairs.map((p) => p.conversationId)).toEqual(['new', 'mid'])
  })
})

describe('findSuggestions: what gets recorded as dismissed', () => {
  const msg = (conv: string, who: string, text: string, n: number) => ({
    conversation_id: conv, sender_type: who, content_text: text, created_at: new Date(n), contact_name: null, agent_name: null,
  })
  const goodPair = (conv: string) => [
    msg(conv, 'customer', 'What is the hostel fee per month?', 1),
    msg(conv, 'agent', 'The hostel fee is Rs 4,000 per month, payable by the 5th of each month.', 2),
  ]

  beforeEach(() => { h.candidates = []; h.rows = []; h.inserts = []; h.reply = '[]' })

  it('does not dismiss chats it never read because of the per-run cap', async () => {
    const n = MAX_CHATS + 3
    h.candidates = Array.from({ length: n }, (_, i) => ({ id: `c${String(i).padStart(2, '0')}` }))
    h.rows = h.candidates.flatMap((c) => goodPair(c.id))
    h.reply = '[]'
    const r = await findSuggestions('acc', 'u1')
    expect(r).toMatchObject({ ok: true })
    const dismissedIds = h.inserts.filter((q) => q.values.includes('dismissed') || /'dismissed'/.test(q.sql)).map((q) => q.values[1])
    // Only the 12 that were read (and judged not general) are recorded; the other 3 stay for next time.
    expect(dismissedIds).toHaveLength(MAX_CHATS)
    expect(dismissedIds).not.toContain('c12')
    expect(dismissedIds).not.toContain('c13')
    expect(dismissedIds).not.toContain('c14')
  })

  it('dismisses a chat that has no usable question and reply', async () => {
    h.candidates = [{ id: 'good' }, { id: 'empty' }]
    h.rows = [...goodPair('good'), msg('empty', 'customer', 'hi', 1)]
    await findSuggestions('acc', 'u1')
    const dismissedIds = h.inserts.map((q) => q.values[1])
    expect(dismissedIds).toContain('empty')
  })

  it('dismisses nothing when the message read hit its limit (a long chat may only look empty)', async () => {
    h.candidates = [{ id: 'c1' }]
    h.rows = Array.from({ length: 4000 }, (_, i) => msg('other', 'customer', 'x', i))
    await findSuggestions('acc', 'u1')
    expect(h.inserts).toEqual([])
  })
})

describe('parseDrafts with the chat\'s names', () => {
  it('drops a draft that brings back a name from its own chat, with an ending', () => {
    const reply = '[{"i":1,"question":"What is the hostel fee?","answer":"Ask Rahulinte office about the hostel fee"},{"i":2,"question":"What is the hostel fee?","answer":"The hostel fee is Rs 4,000 per month."}]'
    const d = parseDrafts(reply, 2, [['Rahul'], ['Asha']])
    expect(d.map((x) => x.i)).toEqual([2])
  })

  it('drops a draft with a left-over date or title and name', () => {
    expect(parseDrafts('[{"i":1,"question":"When does it start?","answer":"Classes start on 12/01/2027 for everyone"}]', 1)).toEqual([])
    expect(parseDrafts('[{"i":1,"question":"Who is in charge?","answer":"Dr. Suresh Nair is in charge of admissions"}]', 1)).toEqual([])
  })
})

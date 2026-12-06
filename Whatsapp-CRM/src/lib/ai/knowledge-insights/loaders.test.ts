import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  sql: [] as string[],
  aiRows: [] as unknown[],
  handoverRows: [] as unknown[],
  findManyArgs: [] as Array<{ where: Record<string, unknown> }>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { sql: string }) => {
      h.sql.push(q.sql)
      return /FROM ai_handovers/.test(q.sql) ? h.handoverRows : h.aiRows
    },
    aiKnowledgeItem: {
      findMany: async (args: { where: Record<string, unknown> }) => { h.findManyArgs.push(args); return [] },
    },
  },
}))
vi.mock('@/lib/ai/reply-sources', () => ({ ensureAiMetaColumn: async () => {} }))
vi.mock('@/lib/ai/knowledge', () => ({ chunkDocument: () => [] }))

import { CUSTOMER_AUDIENCES, loadEntries, loadPieces, loadQuestionEvents, mergeQuestionEvents, MAX_EVENTS } from './loaders'

const w = { accountId: 'acc', from: new Date(0), to: new Date(10) }
const at = (n: number) => new Date(n)

beforeEach(() => { h.sql = []; h.aiRows = []; h.handoverRows = []; h.findManyArgs = [] })

describe('loadQuestionEvents: newest first before the limit', () => {
  it('orders by the reply time, newest first, in an outer query, before the row limit', async () => {
    await loadQuestionEvents(w)
    const ai = h.sql.find((s) => /FROM messages m/.test(s))!
    // DISTINCT ON stays in a subquery with its own ordering; the order that decides
    // which rows survive the limit is the outer one and is newest first.
    expect(ai).toMatch(/SELECT DISTINCT ON \(r\.conversation_id, r\.created_at\)/)
    const outer = ai.slice(ai.lastIndexOf(') t'))
    expect(outer).toMatch(/ORDER BY t\.replied_at DESC\s+LIMIT/)
    expect(ai.indexOf('DISTINCT ON')).toBeLessThan(ai.lastIndexOf('ORDER BY t.replied_at DESC'))
    expect(ai.match(/LIMIT/g)).toHaveLength(1)
    expect(MAX_EVENTS).toBe(5000)
  })

  it('reads the handover log newest first, scoped to the account', async () => {
    await loadQuestionEvents(w)
    const ho = h.sql.find((s) => /FROM ai_handovers/.test(s))!
    expect(ho).toMatch(/ORDER BY created_at DESC\s+LIMIT/)
    expect(ho).toMatch(/account_id = /)
  })
})

describe('mergeQuestionEvents: a handed-over question is counted once', () => {
  const ai = (conv: string, text: string, ai_meta: unknown = null) => ({ conversation_id: conv, text, asked_at: at(1), ai_meta })
  const ho = (conv: string | null, question: string, reason = 'low_confidence') => ({ conversation_id: conv, question, created_at: at(2), reason })

  it('drops the AI-reply row for a question that also went to a person', () => {
    const events = mergeQuestionEvents(
      [ai('c1', 'What is the hostel fee?'), ai('c2', 'Where is the campus?')],
      [ho('c1', '  what is the HOSTEL fee?  ')],
    )
    expect(events.map((e) => [e.text, e.outcome])).toEqual([
      ['Where is the campus?', 'answered'],
      ['  what is the HOSTEL fee?  ', 'handover'],
    ])
  })

  it('keeps the same words asked in a different chat, as two events', () => {
    const events = mergeQuestionEvents([ai('c2', 'hostel fee')], [ho('c1', 'hostel fee')])
    expect(events.map((e) => e.outcome).sort()).toEqual(['answered', 'handover'])
  })

  it('matches a handover whose stored question was cut at 500 characters', () => {
    const long = `fee ${'x'.repeat(700)}`
    const events = mergeQuestionEvents([ai('c1', long)], [ho('c1', long.slice(0, 500))])
    expect(events).toHaveLength(1)
    expect(events[0].outcome).toBe('handover')
  })

  it('labels a weak reply and skips empty text and a handover with no chat id match', () => {
    const events = mergeQuestionEvents([ai('c1', 'fee?', { retrieval: 'none' }), ai('c1', '   ')], [ho(null, 'other')])
    expect(events.map((e) => e.outcome)).toEqual(['weak', 'handover'])
  })
})

describe('entry lists by audience', () => {
  it('a supervisor\'s view asks only for entries customers can be told', async () => {
    await loadEntries('acc', 'customer')
    await loadPieces('acc', 'customer')
    for (const a of h.findManyArgs) expect(a.where.audience).toEqual({ in: CUSTOMER_AUDIENCES })
    expect(CUSTOMER_AUDIENCES).toEqual(['customer', 'both'])
  })

  it('the default is the narrow one', async () => {
    await loadEntries('acc')
    await loadPieces('acc')
    for (const a of h.findManyArgs) expect(a.where.audience).toEqual({ in: CUSTOMER_AUDIENCES })
  })

  it('an admin\'s view has no audience filter, and every query is for the account', async () => {
    await loadEntries('acc', 'all')
    await loadPieces('acc', 'all')
    for (const a of h.findManyArgs) {
      expect(a.where).not.toHaveProperty('audience')
      expect(a.where.account_id).toBe('acc')
    }
  })
})

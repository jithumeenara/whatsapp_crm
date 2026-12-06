import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  message: null as null | Record<string, unknown>,
  customerQ: null as null | { content_text: string },
  inserted: [] as unknown[][],
  prior: [] as Array<{ item_id: string | null }>,
  created: [] as unknown[][],
  updated: [] as unknown[][],
  updateResult: { id: 'Q9' } as { id: string } | null,
  msgWhere: [] as unknown[],
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    message: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        h.msgWhere.push(args.where)
        return 'conversation' in args.where ? h.message : h.customerQ
      },
    },
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      if (/INSERT INTO knowledge_answer_feedback/.test(q.sql)) { h.inserted.push(q.values); return [{ id: 'F1' }] }
      return h.prior
    },
  },
}))
vi.mock('@/lib/ai/reply-sources', () => ({ ensureAiMetaColumn: async () => {} }))
vi.mock('./qa', () => ({
  cleanQa: (q: string, a: string | null) => {
    if (!q?.trim() || !a?.trim()) throw new Error('A Q&A entry needs both a question and an answer.')
    return { question: q.trim(), answer: a.trim() }
  },
  createQaEntry: async (...args: unknown[]) => { h.created.push(args); return { id: 'Q1', name: 'n' } },
  updateQaEntry: async (...args: unknown[]) => { h.updated.push(args); return h.updateResult },
}))

import { saveFeedback, sourceIdsOf } from './feedback'

// The test file is part of the uncommitted batch, so it was adjusted where the rules changed on
// purpose: the reply now carries ai_meta.sources (a Q&A can only be replaced if this reply
// used it) and callers pass their role.
const aiMsg = {
  conversation_id: 'C1', created_at: new Date(10), sender_type: 'bot', bot_source: 'ai_auto_reply', content_text: 'Fee is 9,000',
  ai_meta: { sources: [{ id: 'Q9', name: 'Fee', kind: 'qa' }, { id: 'Q-other', name: 'x', kind: 'qa' }, { id: null, name: 'Company profile', kind: 'company_profile' }] },
  conversation: { contact: { name: 'Rahul Menon' } },
}
const base = { accountId: 'acc', userId: 'u1', role: 'supervisor', messageId: 'M1', correctAnswer: 'Fee is 10,400', action: 'none' as const }

beforeEach(() => {
  h.message = aiMsg; h.customerQ = { content_text: 'What is the fee?' }
  h.inserted = []; h.prior = []; h.created = []; h.updated = []; h.msgWhere = []; h.updateResult = { id: 'Q9' }
})

describe('saveFeedback', () => {
  it('stores the flag with the question and AI words read from the database', async () => {
    const r = await saveFeedback({ ...base, correctAnswer: ' Fee is 10,400 ' })
    expect(r).toMatchObject({ ok: true, action: 'none', item_id: null })
    // account, message, conversation, user, question, ai answer, correct answer, action, item
    expect(h.inserted[0]).toEqual(['acc', 'M1', 'C1', 'u1', 'What is the fee?', 'Fee is 9,000', 'Fee is 10,400', 'none', null])
  })

  it('looks the message up inside the account only', async () => {
    await saveFeedback(base)
    expect(h.msgWhere[0]).toMatchObject({ id: 'M1', conversation: { account_id: 'acc' } })
  })

  it('refuses an unknown message and a message the AI did not write', async () => {
    h.message = null
    expect(await saveFeedback(base)).toMatchObject({ ok: false, status: 404 })
    h.message = { ...aiMsg, sender_type: 'agent', bot_source: null }
    expect(await saveFeedback(base)).toMatchObject({ ok: false, status: 400 })
    expect(h.inserted).toHaveLength(0)
  })

  it('creates a Q&A from the right answer', async () => {
    const r = await saveFeedback({ ...base, action: 'create' })
    expect(r).toMatchObject({ ok: true, action: 'created', item_id: 'Q1' })
    expect(h.created[0]).toEqual(['acc', 'What is the fee?', 'Fee is 10,400', 'answer_feedback'])
  })

  it('needs the right answer to create or update', async () => {
    expect(await saveFeedback({ ...base, correctAnswer: '  ', action: 'create' })).toMatchObject({ ok: false, status: 400 })
    expect(h.created).toHaveLength(0)
  })

  it('updates the chosen Q&A, and says so when it is not this account\'s', async () => {
    expect(await saveFeedback({ ...base, action: 'update', itemId: 'Q9' })).toMatchObject({ ok: true, action: 'updated', item_id: 'Q9' })
    h.updateResult = null
    expect(await saveFeedback({ ...base, action: 'update', itemId: 'Q-other' })).toMatchObject({ ok: false, status: 404 })
  })

  it('pressing create twice updates the first entry instead of adding another', async () => {
    h.prior = [{ item_id: 'Q1' }]
    const r = await saveFeedback({ ...base, action: 'create' })
    expect(r).toMatchObject({ ok: true, action: 'updated', item_id: 'Q1' })
    expect(h.created).toHaveLength(0)
    expect(h.updated[0].slice(0, 3)).toEqual(['acc', 'Q1', 'u1'])
  })

  it('rejects a very long right answer', async () => {
    expect(await saveFeedback({ ...base, correctAnswer: 'x'.repeat(5001) })).toMatchObject({ ok: false, status: 400 })
  })
})

describe('replacing a Q&A', () => {
  it('keeps the entry\'s own question unless a new one is sent', async () => {
    await saveFeedback({ ...base, action: 'update', itemId: 'Q9' })
    // account, entry, user, question (null = keep), answer
    expect(h.updated[0]).toEqual(['acc', 'Q9', 'u1', null, 'Fee is 10,400'])
    await saveFeedback({ ...base, action: 'update', itemId: 'Q9', question: 'What is the MBA fee?' })
    expect(h.updated[1]).toEqual(['acc', 'Q9', 'u1', 'What is the MBA fee?', 'Fee is 10,400'])
  })

  it('only accepts an entry this reply was given', async () => {
    const r = await saveFeedback({ ...base, action: 'update', itemId: 'Q-not-used' })
    expect(r).toMatchObject({ ok: false, status: 400 })
    expect(h.updated).toHaveLength(0)
    expect(h.inserted).toHaveLength(0)
  })

  it('needs an entry to be picked', async () => {
    expect(await saveFeedback({ ...base, action: 'update' })).toMatchObject({ ok: false, status: 400 })
  })

  it('reads the ids out of ai_meta without trusting its shape', () => {
    expect(sourceIdsOf(aiMsg.ai_meta)).toEqual(['Q9', 'Q-other'])
    expect(sourceIdsOf(null)).toEqual([])
    expect(sourceIdsOf({ sources: 'x' })).toEqual([])
    expect(sourceIdsOf({ sources: [null, { id: 5 }, { id: '' }] })).toEqual([])
  })
})

describe('personal details in the question', () => {
  const ask = (text: string) => { h.customerQ = { content_text: text } }

  it('refuses to make a Q&A from a customer question with a phone, name, date or code in it', async () => {
    for (const text of [
      'My number is 9876543210, what is the fee?',
      'Fee for Rahul Menon?',
      'I was born 12/01/1990, am I eligible?',
      'My OTP is 482910, fee?',
      'Is Mr Anil Kumar eligible?',
      'Fee for Rahulinte course?',
    ]) {
      ask(text)
      const r = await saveFeedback({ ...base, action: 'create' })
      expect(r, text).toMatchObject({ ok: false, status: 400 })
    }
    expect(h.created).toHaveLength(0)
    expect(h.inserted).toHaveLength(0)
  })

  it('accepts a clean question the supervisor typed instead', async () => {
    ask('My number is 9876543210, what is the fee?')
    const r = await saveFeedback({ ...base, action: 'create', question: 'What is the MBA fee?' })
    expect(r).toMatchObject({ ok: true, action: 'created' })
    expect(h.created[0]).toEqual(['acc', 'What is the MBA fee?', 'Fee is 10,400', 'answer_feedback'])
  })

  it('also checks a typed question, and an update that sends one', async () => {
    expect(await saveFeedback({ ...base, action: 'create', question: 'Call 9876543210 about fees' })).toMatchObject({ ok: false, status: 400 })
    expect(await saveFeedback({ ...base, action: 'update', itemId: 'Q9', question: 'Fee for Mrs Latha Nair?' })).toMatchObject({ ok: false, status: 400 })
  })

  it('does not check the question when an update keeps the entry\'s own', async () => {
    ask('My number is 9876543210, what is the fee?')
    expect(await saveFeedback({ ...base, action: 'update', itemId: 'Q9' })).toMatchObject({ ok: true, action: 'updated' })
  })

  it('a flag alone stores the customer\'s words as they were (it is a private record)', async () => {
    ask('My number is 9876543210, what is the fee?')
    expect(await saveFeedback(base)).toMatchObject({ ok: true, action: 'none' })
  })
})

describe('who may flag which reply', () => {
  it('an agent only reaches chats assigned to them', async () => {
    await saveFeedback({ ...base, role: 'agent' })
    expect(h.msgWhere[0]).toMatchObject({ id: 'M1', conversation: { account_id: 'acc', assigned_agent_id: 'u1' } })
  })

  it('a chat assigned to somebody else is "not found" for an agent', async () => {
    h.message = null // what the assigned_agent_id filter returns for it
    expect(await saveFeedback({ ...base, role: 'agent' })).toMatchObject({ ok: false, status: 404 })
    expect(h.inserted).toHaveLength(0)
  })

  it('supervisor, admin and owner see every chat of the account', async () => {
    for (const role of ['supervisor', 'admin', 'owner']) {
      h.msgWhere = []
      await saveFeedback({ ...base, role })
      expect((h.msgWhere[0] as { conversation: Record<string, unknown> }).conversation).toEqual({ account_id: 'acc' })
    }
  })

  it('with no role given the narrowest view is used', async () => {
    const { role: _drop, ...noRole } = base
    void _drop
    await saveFeedback(noRole)
    expect(h.msgWhere[0]).toMatchObject({ conversation: { assigned_agent_id: 'u1' } })
  })
})

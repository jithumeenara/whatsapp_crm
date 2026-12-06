import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Contextual chunking: the context is written once for a new passage, is
 * embedded and indexed with it, and every failure falls back to a plain
 * "<title> — <heading>" context. Also: the Postgres word search is scoped
 * to the account.
 */

const h = vi.hoisted(() => ({
  budgetOver: false,
  generateCalls: 0,
  generateFails: false,
  embeddedTexts: [] as string[],
  existingHashes: [] as string[],
  inserts: [] as Array<{ sql: string; values: unknown[] }>,
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  keywordIndexed: true,
  budgetCalls: 0,
}))

vi.mock('@/lib/ai/genai', () => ({
  TaskType: { RETRIEVAL_DOCUMENT: 'RETRIEVAL_DOCUMENT', RETRIEVAL_QUERY: 'RETRIEVAL_QUERY' },
  SchemaType: {},
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        embedContent: async (req: { content: { parts: Array<{ text: string }> } }) => {
          h.embeddedTexts.push(req.content.parts[0].text)
          return { embedding: { values: [0.1, 0.2] } }
        },
        generateContent: async () => {
          h.generateCalls++
          if (h.generateFails) throw new Error('model down')
          return { response: { text: () => 'From Fees, section Gold loan: the fee of the gold loan course.', usageMetadata: {} } }
        },
      }
    }
  },
}))
vi.mock('./budget', () => ({ aiBudgetState: async () => { h.budgetCalls++; return { over: h.budgetOver } } }))
vi.mock('./usage', () => ({
  recordAiUsage: async () => {},
  estimateTokensFromText: () => 1,
  tokensFromGemini: () => ({}),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      h.queries.push({ sql: q.sql, values: q.values })
      if (/FROM ai_configs/.test(q.sql)) return []
      if (/SELECT content_hash FROM ai_knowledge_embeddings/.test(q.sql)) return h.existingHashes.map((content_hash) => ({ content_hash }))
      if (/content_text IS NOT NULL\s*\) AS exists/.test(q.sql)) return [{ exists: h.keywordIndexed }]
      return []
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      h.inserts.push({ sql: q.sql, values: q.values })
      return 1
    },
  },
}))

import { contextualText, deterministicContext, generateChunkContext } from './chunk-context'
import { findKeywordKnowledge, ftsQueryText, syncKnowledgeEmbeddings } from './embeddings'

beforeEach(() => {
  h.budgetOver = false
  h.generateCalls = 0
  h.generateFails = false
  h.embeddedTexts = []
  h.existingHashes = []
  h.inserts = []
  h.queries = []
  h.keywordIndexed = true
  h.budgetCalls = 0
})

// A passage long enough to be worth a model call (short ones keep the plain context).
const LONG = 'The gold loan programme runs for several days and covers valuation, risk and recovery. '.repeat(5)

describe('deterministic context', () => {
  it('is "<title> — <heading>" when the passage opens with a heading line', () => {
    expect(deterministicContext('Fees', 'Gold loan:\nThe fee is 4,500.')).toBe('Fees — Gold loan')
  })
  it('is just the title when there is no heading, and works with Malayalam', () => {
    expect(deterministicContext('ഫീസ്', 'ഫീസ് 4,500 രൂപയാണ്.')).toBe('ഫീസ്')
  })
  it('contextualText puts the context in front, and leaves the text alone with none', () => {
    expect(contextualText('From Fees', 'body')).toBe('From Fees\nbody')
    expect(contextualText('', 'body')).toBe('body')
  })
})

describe('generateChunkContext', () => {
  it('no key: the deterministic context, no model call', async () => {
    const r = await generateChunkContext({ apiKey: '', title: 'Fees', text: 'Gold loan:\nfee' })
    expect(r).toEqual({ context: 'Fees — Gold loan', generated: false })
    expect(h.generateCalls).toBe(0)
  })
  it('budget used up: the deterministic context, no model call', async () => {
    h.budgetOver = true
    const r = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: LONG })
    expect(r.generated).toBe(false)
    expect(h.generateCalls).toBe(0)
  })
  it('model error: the deterministic context', async () => {
    h.generateFails = true
    const r = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: LONG })
    expect(r).toEqual({ context: 'Fees', generated: false })
  })
  it('model answer is used', async () => {
    const r = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: LONG })
    expect(r.generated).toBe(true)
    expect(r.context).toMatch(/^From Fees, section Gold loan/)
  })
  it('a short passage never costs a model call or a budget read: the plain context', async () => {
    const r = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: 'Gold loan:\nfee 4,500' })
    expect(r).toEqual({ context: 'Fees — Gold loan', generated: false })
    expect(h.generateCalls).toBe(0)
    expect(h.budgetCalls).toBe(0)
  })
  it('a caller that already read the budget is not charged a second read', async () => {
    const over = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: LONG, budgetOver: true })
    expect(over.generated).toBe(false)
    const ok = await generateChunkContext({ apiKey: 'k', accountId: 'acc', title: 'Fees', text: LONG, budgetOver: false })
    expect(ok.generated).toBe(true)
    expect(h.budgetCalls).toBe(0)
  })
})

describe('sync: context is embedded and stored, only for new passages', () => {
  const item = (n: number) => ({ kind: 'chunk' as const, title: 'Fees', text: `Fees\nGold loan fee number ${n}`, body: `${LONG}Gold loan fee number ${n}`, contentHash: `h${n}` })

  it('the embedded text and the stored search text both carry the context', async () => {
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [item(1)], accountId: 'acc' })
    expect(r.embedded).toBe(1)
    expect(h.embeddedTexts[0]).toMatch(/^From Fees, section Gold loan: [\s\S]*\nFees\nGold loan fee number 1$/)
    const values = h.inserts[0].values
    expect(values).toContain('From Fees, section Gold loan: the fee of the gold loan course.')
    expect(values.some((v) => typeof v === 'string' && v.startsWith('From Fees, section Gold loan') && v.endsWith('number 1'))).toBe(true)
  })

  it('a passage whose hash is already stored gets no context and no embedding', async () => {
    h.existingHashes = ['h1']
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [item(1), item(2)], accountId: 'acc' })
    expect(r.embedded).toBe(1)
    expect(h.generateCalls).toBe(1)
    expect(h.embeddedTexts).toHaveLength(1)
    expect(h.embeddedTexts[0]).toContain('number 2')
  })

  it('model down: training still works, with the plain context', async () => {
    h.generateFails = true
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [item(1)], accountId: 'acc' })
    expect(r.embedded).toBe(1)
    expect(r.failed).toBe(0)
    expect(h.embeddedTexts[0].startsWith('Fees\n')).toBe(true)
  })

  it('the budget is read once for the whole run, not once per passage', async () => {
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [item(1), item(2), item(3), item(4), item(5)], accountId: 'acc' })
    expect(r.embedded).toBe(5)
    expect(h.generateCalls).toBe(5)
    expect(h.budgetCalls).toBe(1)
  })

  it('budget used up: every passage still trains, with the plain context and no model call', async () => {
    h.budgetOver = true
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [item(1), item(2)], accountId: 'acc' })
    expect(r.embedded).toBe(2)
    expect(h.generateCalls).toBe(0)
    expect(h.budgetCalls).toBe(1)
  })

  it('short passages (a table or sheet row) get the plain context: no model call, no budget read', async () => {
    const short = (n: number) => ({ kind: 'chunk' as const, title: 'Fees', text: `Fees\nGold loan:\nfee ${n}`, body: `Gold loan:\nfee ${n}`, contentHash: `s${n}` })
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [short(1), short(2)], accountId: 'acc' })
    expect(r.embedded).toBe(2)
    expect(h.generateCalls).toBe(0)
    expect(h.budgetCalls).toBe(0)
    expect(h.embeddedTexts[0].startsWith('Fees — Gold loan\nFees\nGold loan:')).toBe(true)
  })
})

describe('word search is scoped to the account', () => {
  it('every query filters by ai_config_id and the model, with the id as a bound value', async () => {
    const found = await findKeywordKnowledge({ aiConfigId: 'cfg-123', terms: ['stp-m', 'dates'] })
    expect(found).toEqual({ fts: [], trigram: [] })
    const search = h.queries.filter((q) => /websearch_to_tsquery|word_similarity/.test(q.sql))
    expect(search.length).toBeGreaterThanOrEqual(1)
    for (const q of search) {
      expect(q.sql).toMatch(/ai_config_id = [?$]\d*::uuid/)
      expect(q.sql).toMatch(/embedding_model = [?$]/)
      expect(q.values).toContain('cfg-123')
      // The question's words are never spliced into the SQL text.
      expect(q.sql).not.toMatch(/stpm|dates/)
    }
  })

  it('returns null (use the in-app overlap) when no passage has stored text yet', async () => {
    h.keywordIndexed = false
    expect(await findKeywordKnowledge({ aiConfigId: 'cfg-nodata', terms: ['fee'] })).toBeNull()
  })

  it('builds a query that cannot be a syntax error', () => {
    expect(ftsQueryText(["a'b", 'STP-M', 'ഫീസ്', '&|!', 'x'])).toBe('ab or stpm or ഫീസ്')
  })
})

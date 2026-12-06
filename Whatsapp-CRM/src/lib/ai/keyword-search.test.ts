import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The words index (migration 214) in embeddings.ts:
 *  - ready only when no passage lacks its stored text, and older passages
 *    get that text at the next sync (no model call, no re-embedding);
 *  - ranked by length-normalised ts_rank_cd, 80 candidates;
 *  - pg_trgm is switched off for good only by a "does not exist" error;
 *  - hasEmbeddings answers false (not an exception) when the table or the
 *    vector extension is missing.
 */

const h = vi.hoisted(() => ({
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  executes: [] as Array<{ sql: string; values: unknown[] }>,
  embedCalls: 0,
  generateCalls: 0,
  /** { exists, missing } answer of the readiness query. */
  readiness: { exists: true, missing: false },
  ftsRows: [] as Array<{ content_hash: string; kind: string; rank: number }>,
  trigramRows: [] as Array<{ content_hash: string; kind: string; rank: number }>,
  trigramError: null as unknown,
  nullTextHashes: [] as string[],
  existingHashes: [] as string[],
  existsError: null as unknown,
  backfillFails: false,
}))

vi.mock('@/lib/ai/genai', () => ({
  TaskType: { RETRIEVAL_DOCUMENT: 'RETRIEVAL_DOCUMENT', RETRIEVAL_QUERY: 'RETRIEVAL_QUERY' },
  SchemaType: {},
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return {
        embedContent: async () => {
          h.embedCalls++
          return { embedding: { values: [0.1, 0.2] } }
        },
        generateContent: async () => {
          h.generateCalls++
          return { response: { text: () => 'ctx', usageMetadata: {} } }
        },
      }
    }
  },
}))
vi.mock('./budget', () => ({ aiBudgetState: async () => ({ over: false }) }))
vi.mock('./usage', () => ({ recordAiUsage: async () => {}, estimateTokensFromText: () => 1, tokensFromGemini: () => ({}) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async (q: { sql: string; values: unknown[] }) => {
      h.queries.push({ sql: q.sql, values: q.values })
      if (/FROM ai_configs/.test(q.sql)) return []
      if (/\) AS exists\s*,/.test(q.sql) || /content_text IS NOT NULL\s*\) AS exists/.test(q.sql)) return [h.readiness]
      if (/websearch_to_tsquery/.test(q.sql)) return h.ftsRows
      if (/word_similarity/.test(q.sql)) {
        if (h.trigramError) throw h.trigramError
        return h.trigramRows
      }
      if (/content_text IS NULL/.test(q.sql)) {
        if (h.backfillFails) throw new Error('column "content_text" does not exist')
        return h.nullTextHashes.map((content_hash) => ({ content_hash }))
      }
      if (/SELECT content_hash FROM ai_knowledge_embeddings/.test(q.sql)) return h.existingHashes.map((content_hash) => ({ content_hash }))
      if (/SELECT EXISTS\(\s*SELECT 1 FROM ai_knowledge_embeddings/.test(q.sql)) {
        if (h.existsError) throw h.existsError
        return [{ exists: true }]
      }
      return []
    },
    $executeRaw: async (q: { sql: string; values: unknown[] }) => {
      h.executes.push({ sql: q.sql, values: q.values })
      return 1
    },
  },
}))

import {
  findKeywordKnowledge,
  hasEmbeddings,
  invalidateHasEmbeddings,
  isMissingFeatureError,
  resetKeywordSearchState,
  syncKnowledgeEmbeddings,
} from './embeddings'

const trigramQueries = () => h.queries.filter((q) => /word_similarity/.test(q.sql))

beforeEach(() => {
  h.queries = []
  h.executes = []
  h.embedCalls = 0
  h.generateCalls = 0
  h.readiness = { exists: true, missing: false }
  h.ftsRows = []
  h.trigramRows = []
  h.trigramError = null
  h.nullTextHashes = []
  h.existingHashes = []
  h.existsError = null
  h.backfillFails = false
  resetKeywordSearchState()
  invalidateHasEmbeddings('cfg')
})

describe('word index readiness', () => {
  it('is ready when every passage has its text', async () => {
    expect(await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['fee'] })).toEqual({ fts: [], trigram: [] })
  })

  it('is NOT ready while one passage still lacks its text (older passages would vanish from word search)', async () => {
    h.readiness = { exists: true, missing: true }
    expect(await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['fee'] })).toBeNull()
  })

  it('is not ready when no passage has text', async () => {
    h.readiness = { exists: false, missing: true }
    expect(await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['fee'] })).toBeNull()
  })
})

describe('backfill of older passages at sync', () => {
  const items = [
    { kind: 'chunk' as const, title: 'Fees', text: 'Fees\nGold loan:\nfee 4,500', body: 'Gold loan:\nfee 4,500', contentHash: 'old-chunk' },
    { kind: 'qa' as const, text: 'What is the fee?\nIt is 4,500.', contentHash: 'old-qa' },
    { kind: 'qa' as const, text: 'Where?\nHere.', contentHash: 'has-text' },
  ]

  it('gives a row with no text its searchable text, without a model call or a new embedding', async () => {
    h.existingHashes = ['old-chunk', 'old-qa', 'has-text']
    h.nullTextHashes = ['old-chunk', 'old-qa']
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items, accountId: 'acc' })
    expect(r.embedded).toBe(0)
    expect(h.embedCalls).toBe(0)
    expect(h.generateCalls).toBe(0)
    const update = h.executes.find((e) => /UPDATE ai_knowledge_embeddings/.test(e.sql))
    expect(update).toBeTruthy()
    expect(update!.sql).toMatch(/content_text IS NULL/)
    const [hashes, texts, contexts] = update!.values.filter((v) => Array.isArray(v)) as string[][]
    expect(hashes).toEqual(['old-chunk', 'old-qa'])
    // The plain context ("<title> — <heading>") is in front of the passage text.
    expect(texts[0]).toBe('Fees — Gold loan\nFees\nGold loan:\nfee 4,500')
    expect(contexts[0]).toBe('Fees — Gold loan')
    expect(texts[1]).toBe('What is the fee?\nIt is 4,500.')
    expect(contexts[1]).toBe('')
  })

  it('leaves a row alone whose hash is no longer current (it is deleted, not filled)', async () => {
    h.existingHashes = ['gone']
    h.nullTextHashes = ['gone']
    await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items, accountId: 'acc' })
    expect(h.executes.some((e) => /UPDATE ai_knowledge_embeddings/.test(e.sql))).toBe(false)
    expect(h.executes.some((e) => /DELETE FROM ai_knowledge_embeddings/.test(e.sql))).toBe(true)
  })

  it('a database without the column does not break the sync', async () => {
    h.backfillFails = true
    const r = await syncKnowledgeEmbeddings({ aiConfigId: 'cfg', apiKey: 'k', items: [items[1]], accountId: 'acc' })
    expect(r.failed).toBe(0)
    expect(r.embedded).toBe(1)
  })
})

describe('keyword ranking', () => {
  it('uses ts_rank_cd normalised by length (2|32) and asks for 80 candidates', async () => {
    await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['fee', 'details'] })
    const fts = h.queries.find((q) => /websearch_to_tsquery/.test(q.sql))!
    expect(fts.sql).toMatch(/ts_rank_cd\(to_tsvector\('simple', coalesce\(content_text, ''\)\), q\.query, 34\)/)
    expect(fts.values).toContain(80)
  })
})

describe('pg_trgm is switched off only when the server lacks it', () => {
  it('"function does not exist" (Postgres 42883): never asked again', async () => {
    h.trigramError = Object.assign(new Error('Raw query failed. Code: `42883`. Message: `function word_similarity(text, text) does not exist`'), { code: 'P2010', meta: { code: '42883' } })
    const first = await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['stp-m'] })
    expect(first).toEqual({ fts: [], trigram: [] })
    expect(trigramQueries()).toHaveLength(1)
    await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['stp-m'] })
    expect(trigramQueries()).toHaveLength(1)
  })

  it('a timeout or a dropped connection is transient: the next call tries again', async () => {
    h.trigramError = new Error('canceling statement due to statement timeout')
    await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['stp-m'] })
    expect(trigramQueries()).toHaveLength(1)
    h.trigramError = null
    h.trigramRows = [{ content_hash: 'a', kind: 'chunk', rank: 0.9 }]
    const second = await findKeywordKnowledge({ aiConfigId: 'cfg', terms: ['stp-m'] })
    expect(trigramQueries()).toHaveLength(2)
    expect(second?.trigram.map((m) => m.contentHash)).toEqual(['a'])
  })

  it('recognises the errors that mean "not available here"', () => {
    expect(isMissingFeatureError(Object.assign(new Error('x'), { meta: { code: '42883' } }))).toBe(true)
    expect(isMissingFeatureError(Object.assign(new Error('x'), { code: '42704' }))).toBe(true)
    expect(isMissingFeatureError(new Error('Raw query failed. Code: `42883`. Message: `boom`'))).toBe(true)
    expect(isMissingFeatureError(new Error('function word_similarity(text, text) does not exist'))).toBe(true)
    expect(isMissingFeatureError(new Error('operator does not exist: text <% text'))).toBe(true)
  })

  it('and not the transient ones', () => {
    expect(isMissingFeatureError(new Error('Connection terminated unexpectedly'))).toBe(false)
    expect(isMissingFeatureError(new Error('canceling statement due to statement timeout'))).toBe(false)
    expect(isMissingFeatureError(Object.assign(new Error('deadlock detected'), { meta: { code: '40P01' } }))).toBe(false)
    expect(isMissingFeatureError(new Error('relation "ai_knowledge_embeddings" does not exist'))).toBe(false)
    expect(isMissingFeatureError(null)).toBe(false)
  })
})

describe('hasEmbeddings when the table or the vector extension is missing', () => {
  it('answers false instead of throwing, and does not remember the failure', async () => {
    h.existsError = new Error('relation "ai_knowledge_embeddings" does not exist')
    expect(await hasEmbeddings('cfg')).toBe(false)
    h.existsError = null
    expect(await hasEmbeddings('cfg')).toBe(true)
  })
})

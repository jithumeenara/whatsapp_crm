import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRunMetrics, faithfulOf, faithfulnessRate, rankOf, retrievalCase, summarizeRetrieval } from './retrieval-metrics'
import { SAMPLE_CASES, SAMPLE_KNOWLEDGE, runRetrievalSample } from './retrieval-sample'

describe('rankOf', () => {
  it('is 1-based, loose on case and spacing, and null on a miss or no expectation', () => {
    expect(rankOf('price  list', ['Hours', 'Price List 2026'])).toBe(2)
    expect(rankOf('Price list', ['Hours'])).toBeNull()
    expect(rankOf(null, ['Hours'])).toBeNull()
  })
})

describe('recall@k and MRR', () => {
  it('scores found-first above found-late, and a miss as zero', () => {
    const cases = [
      retrievalCase('A', ['A', 'B']), // rank 1
      retrievalCase('B', ['A', 'B']), // rank 2
      retrievalCase('D', ['A', 'B', 'C', 'X', 'D']), // rank 5
      retrievalCase('Z', ['A']), // miss
      retrievalCase(null, ['A']), // not scored
    ]
    const s = summarizeRetrieval(cases)
    expect(s.scored).toBe(4)
    expect(s.recall.at_1).toBe(1 / 4)
    expect(s.recall.at_3).toBe(2 / 4)
    expect(s.recall.at_5).toBe(3 / 4)
    expect(s.mrr).toBeCloseTo((1 + 0.5 + 0.2 + 0) / 4)
  })

  it('has nothing to say, not zero, when no case names a source', () => {
    const s = summarizeRetrieval([retrievalCase(null, [])])
    expect(s.mrr).toBeNull()
    expect(s.recall.at_1).toBeNull()
  })
})

describe('faithfulness', () => {
  it('counts only replies the check actually ran on', () => {
    expect(faithfulOf(null)).toBeNull()
    expect(faithfulOf({ ok: false })).toBe(false)
    expect(faithfulnessRate([true, false, null, true])).toEqual({ measured: 3, rate: 2 / 3 })
    expect(faithfulnessRate([null]).rate).toBeNull()
  })

  it('builds one run total', () => {
    const m = buildRunMetrics([
      { case_id: 'a', scored: true, rank: 1, faithful: true },
      { case_id: 'b', scored: true, rank: null, faithful: false },
    ])
    expect(m.retrieval.mrr).toBe(0.5)
    expect(m.faithfulness.rate).toBe(0.5)
  })
})

describe('built-in sample set', () => {
  it('covers Malayalam script, Manglish and English, and names no industry', () => {
    const langs = new Set(SAMPLE_CASES.map((c) => c.language))
    expect([...langs].sort()).toEqual(['english', 'malayalam', 'manglish'])
    const text = [...SAMPLE_CASES.map((c) => c.question), ...SAMPLE_KNOWLEDGE.map((d) => d.content)].join(' ').toLowerCase()
    for (const w of ['course', 'student', 'institute', 'batch', 'hostel', 'placement', 'acsti', 'bank']) expect(text).not.toContain(w)
  })

  it('every case points at a source that exists', () => {
    for (const c of SAMPLE_CASES) expect(SAMPLE_KNOWLEDGE.some((d) => d.title === c.expected_source)).toBe(true)
  })

  it('runs offline and finds the English questions', async () => {
    const r = await runRetrievalSample()
    expect(r.byLanguage.english.recall.at_5).toBe(1)
    expect(r.total.scored).toBe(SAMPLE_CASES.length)
  })
})

describe('cross-tenant: retrieval never reaches another account\'s knowledge', () => {
  it('loadKnowledge asks only for the given config, and every vector/keyword query is filtered by ai_config_id', async () => {
    const findMany = vi.fn(async () => [])
    vi.resetModules()
    vi.doMock('@/lib/db', () => ({ prisma: { aiKnowledgeItem: { findMany }, $queryRaw: vi.fn(async () => []) } }))
    const { loadKnowledge } = await import('../knowledge-store')
    await loadKnowledge('config-of-account-A', 'customer')
    expect(findMany).toHaveBeenCalledTimes(1)
    const where = (findMany.mock.calls[0] as unknown as [{ where: { ai_config_id?: string } }])[0].where
    expect(where.ai_config_id).toBe('config-of-account-A')
    vi.doUnmock('@/lib/db')
  })

  it('every raw query on the embeddings table in embeddings.ts is scoped by ai_config_id', () => {
    const src = readFileSync(join(__dirname, '..', 'embeddings.ts'), 'utf8')
    const queries = src.split(/\$queryRaw|\$executeRaw/).slice(1).map((s) => s.slice(0, 900).split(/\n\s*\)\s*\n/)[0])
    const onTable = queries.filter((q) => /ai_knowledge_embeddings/.test(q))
    expect(onTable.length).toBeGreaterThan(5)
    for (const q of onTable) expect(q).toMatch(/ai_config_id/)
  })

  it('a test run loads its config and its cases scoped by account_id', () => {
    const src = readFileSync(join(__dirname, 'runner.ts'), 'utf8')
    expect(src).toMatch(/aiConfig\.findFirst\(\{\s*where: \{ id: args\.aiConfigId, account_id: args\.accountId \}/)
    expect(src).toMatch(/aiEvalCase\.findMany\(\{\s*where: \{ ai_config_id: args\.aiConfigId, account_id: args\.accountId/)
  })

  it('a run for another account\'s config is refused', async () => {
    vi.resetModules()
    const findFirst = vi.fn(async () => null)
    vi.doMock('@/lib/db', () => ({ prisma: { aiConfig: { findFirst } } }))
    const { runEvalSuite } = await import('./runner')
    await expect(runEvalSuite({ accountId: 'A', aiConfigId: 'config-of-B' })).rejects.toThrow(/not configured/)
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'config-of-B', account_id: 'A' } })
    vi.doUnmock('@/lib/db')
  }, 180_000)
})

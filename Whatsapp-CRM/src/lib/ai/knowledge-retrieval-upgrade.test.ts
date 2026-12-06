import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Retrieval upgrade: Postgres word search fused with the search by meaning,
 * re-ranking scores that cap confidence, and "Semantic only" that really is.
 */

const h = vi.hoisted(() => ({
  synced: true,
  embedFails: false,
  semanticHits: [] as string[],
  // null = the words index is unavailable on this server.
  keyword: null as null | { fts: string[]; trigram: string[] },
  keywordCalls: 0,
}))

vi.mock('./embeddings', async () => {
  const actual = await vi.importActual<typeof import('./embeddings')>('./embeddings')
  return {
    ...actual,
    hasEmbeddings: async () => h.synced,
    embedQuery: async () => {
      if (h.embedFails) throw new Error('embedding down')
      return [0]
    },
    findSimilarKnowledge: async () =>
      h.semanticHits.map((hash, i) => ({ contentHash: hash, kind: 'chunk' as const, similarity: 0.8 - i * 0.05 })),
    findKeywordKnowledge: async () => {
      h.keywordCalls++
      if (!h.keyword) return null
      const m = (hash: string, i: number) => ({ contentHash: hash, kind: 'chunk' as const, similarity: 1 - i * 0.1 })
      return { fts: h.keyword.fts.map(m), trigram: h.keyword.trigram.map(m) }
    },
  }
})

import { reciprocalRankFusion, selectRelevantContext } from './knowledge'
import { chunkContentHash } from './embeddings'

const docs = [
  { id: 'fees', title: 'Fees', content: 'Fee details for every programme are on the Training page.' },
  { id: 'hostel', title: 'Hostel', content: 'Hostel rooms are available on the campus.' },
  { id: 'stpm', title: 'STP (M)', content: 'Programme code STP-M-2026 runs 12 to 16 October for the Ministerial Cadre.' },
]
const hashOf = (id: string) => {
  const d = docs.find((x) => x.id === id)!
  return chunkContentHash({ title: d.title, text: d.content })
}
const semantic = { aiConfigId: 'cfg', geminiApiKey: 'key' }

beforeEach(() => {
  h.synced = true
  h.embedFails = false
  h.semanticHits = []
  h.keyword = null
  h.keywordCalls = 0
})

describe('reciprocal rank fusion of three lists', () => {
  it('an item found by all three rises above one found by a single list', () => {
    const fused = reciprocalRankFusion([['a', 'b'], ['c', 'a'], ['c', 'd', 'a']], (s) => s)
    expect(fused[0]).toBe('a')
    expect(fused[1]).toBe('c')
    expect(new Set(fused)).toEqual(new Set(['a', 'b', 'c', 'd']))
  })
})

describe('word search from Postgres is fused with the search by meaning', () => {
  it('adds the exact code match the meaning search missed', async () => {
    h.semanticHits = [hashOf('fees'), hashOf('hostel')]
    h.keyword = { fts: [hashOf('stpm')], trigram: [] }
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('stpm')
    expect(h.keywordCalls).toBe(1)
  })

  it('a trigram hit (a short name or code) is fused too', async () => {
    h.semanticHits = [hashOf('hostel')]
    h.keyword = { fts: [], trigram: [hashOf('stpm')] }
    const selected = await selectRelevantContext('zzq', [], docs, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('stpm')
  })

  it('ignores a word hit that is not in the caller\'s own knowledge', async () => {
    h.semanticHits = [hashOf('hostel')]
    h.keyword = { fts: ['not-in-this-callers-knowledge'], trigram: [] }
    const selected = await selectRelevantContext('where to stay', [], docs, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toEqual(['hostel'])
  })

  it('falls back to the in-app word overlap when the Postgres search is unavailable', async () => {
    h.semanticHits = [hashOf('fees'), hashOf('hostel')]
    h.keyword = null
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('stpm')
  })
})

describe('bug #10: "Semantic only" must not fall back to keyword search', () => {
  // Changed on purpose (review finding 8): with nothing embedded there is no
  // meaning search to be "only" about, so words answer — as in Auto. Only a
  // failed embedding call leaves the answer empty (next test).
  it('nothing embedded yet (or no vector table): words are used, not an empty answer', async () => {
    h.synced = false
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 2, semantic, semanticOnly: true })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('stpm')
  })

  it('the embedding call failed: still empty, not keyword matches', async () => {
    h.embedFails = true
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 2, semantic, semanticOnly: true })
    expect(selected.documentChunks).toEqual([])
    expect(selected.confidence).toBe(0)
  })

  it('no word matches are fused into the meaning results', async () => {
    h.semanticHits = [hashOf('hostel')]
    h.keyword = { fts: [hashOf('stpm')], trigram: [] }
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 3, semantic, semanticOnly: true })
    expect(selected.documentChunks.map((c) => c.sourceId)).toEqual(['hostel'])
    expect(h.keywordCalls).toBe(0)
  })

  it('auto mode still falls back to keyword search (unchanged)', async () => {
    h.synced = false
    const selected = await selectRelevantContext('STP-M-2026 dates', [], docs, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('stpm')
  })
})

describe('re-ranking scores feed confidence', () => {
  const refunds = [
    { id: 'p1', title: 'Product refunds', content: 'Products can be returned within 7 days.' },
    { id: 'p2', title: 'Service refunds', content: 'Services are refunded only before the appointment.' },
    { id: 'p3', title: 'Hours', content: 'Open 9 to 5.' },
  ]
  const hashes = refunds.map((d) => chunkContentHash({ title: d.title, text: d.content }))
  const run = (scores: number[]) =>
    selectRelevantContext('can I get my money back', [], refunds, {
      maxDocChunks: 1,
      semantic,
      rerank: async () => ({ order: [1, 0, 2], scores }),
    })

  it('a low best score caps the confidence and is reported', async () => {
    h.semanticHits = hashes
    const selected = await run([0.1, 0.2, 0.05])
    expect(selected.rerankTopScore).toBeCloseTo(0.2)
    expect(selected.confidence).toBeCloseTo(0.2)
  })

  it('a good best score leaves the meaning confidence alone', async () => {
    h.semanticHits = hashes
    const selected = await run([0.3, 0.9, 0.1])
    expect(selected.rerankTopScore).toBeCloseTo(0.9)
    expect(selected.confidence).toBeCloseTo(0.8)
  })

  it('a re-ranker that returns only an order changes nothing about confidence', async () => {
    h.semanticHits = hashes
    const selected = await selectRelevantContext('can I get my money back', [], refunds, {
      maxDocChunks: 1,
      semantic,
      rerank: async () => [1, 0, 2],
    })
    expect(selected.rerankTopScore).toBeUndefined()
    expect(selected.confidence).toBeCloseTo(0.8)
  })
})

describe('word list: Postgres words and in-app overlap are one list, one vote', () => {
  const extra = [
    ...docs,
    { id: 'hostel2', title: 'Hostel for women', content: 'Hostel rooms for women are on the campus too.' },
    { id: 'titled', title: 'Fees STP', content: 'Runs 12 to 16 October for the Ministerial Cadre.' },
  ]
  const hashFor = (id: string) => {
    const d = extra.find((x) => x.id === id)!
    return chunkContentHash({ title: d.title, text: d.content })
  }

  it('a passage the word index cannot see (no stored text yet) is still found, beside one it can', async () => {
    // Postgres finds only "hostel"; "hostel2" has no stored text, so only the
    // in-app overlap can see it. Both must come back.
    h.semanticHits = []
    h.keyword = { fts: [hashFor('hostel')], trigram: [] }
    const selected = await selectRelevantContext('hostel rooms campus', [], extra, { maxDocChunks: 4, semantic })
    const ids = selected.documentChunks.map((c) => c.sourceId)
    expect(ids).toContain('hostel')
    expect(ids).toContain('hostel2')
  })

  it('with the Postgres search on, the in-app overlap still finds what it found before (Malayalam endings)', async () => {
    const ml = [{ id: 'fee', title: 'Fees', content: 'ഫീസ് 4500 രൂപയാണ്. ഇത് ഒക്ടോബറിൽ അടയ്ക്കണം.' }]
    h.semanticHits = []
    h.keyword = { fts: [], trigram: [] }
    const selected = await selectRelevantContext('ഫീസിൽ ഇളവ് ഉണ്ടോ ഫീസ് ഒക്ടോബർ', [], ml, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toEqual(['fee'])
  })

  it('the top meaning hit is not outranked by a passage that only matched the word searches', async () => {
    // "stpm" is found by full-text, trigram AND the in-app overlap — three
    // searches, but one list, so one vote against the meaning search's one.
    h.semanticHits = [hashFor('hostel')]
    h.keyword = { fts: [hashFor('stpm')], trigram: [hashFor('stpm')] }
    const selected = await selectRelevantContext('STP-M-2026 dates', [], extra, { maxDocChunks: 1, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toEqual(['hostel'])
  })

  it('a passage found by both meaning and words still rises above one found by a single list', async () => {
    h.semanticHits = [hashFor('hostel'), hashFor('fees')]
    h.keyword = { fts: [hashFor('fees')], trigram: [] }
    const selected = await selectRelevantContext('fee details programme', [], extra, { maxDocChunks: 2, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toEqual(['fees', 'hostel'])
  })

  it('common Manglish and Malayalam question words do not raise the "half the words" bar', async () => {
    h.semanticHits = []
    h.keyword = null
    // Before: "etra" and "aano" counted as words, so one real word of three
    // fell short of the bar of two.
    const manglish = await selectRelevantContext('fee etra aano', [], extra, { maxDocChunks: 3, semantic })
    expect(manglish.documentChunks.map((c) => c.sourceId)).toContain('fees')
    const ml = [{ id: 'fee', title: 'Fees', content: 'ഫീസ് 4500 രൂപയാണ്.' }]
    const malayalam = await selectRelevantContext('ഹോസ്റ്റൽ ഫീസ് എത്ര', [], ml, { maxDocChunks: 3, semantic })
    expect(malayalam.documentChunks.map((c) => c.sourceId)).toEqual(['fee'])
  })

  it('a full-text hit counts its entry title words too (the index holds them)', async () => {
    // "stp october dates": the passage text has "october" only; "stp" is in
    // its title. Found by the index alone (the in-app overlap reads text).
    h.semanticHits = []
    h.keyword = { fts: [hashFor('titled')], trigram: [] }
    const selected = await selectRelevantContext('stp october dates', [], extra, { maxDocChunks: 3, semantic })
    expect(selected.documentChunks.map((c) => c.sourceId)).toContain('titled')
  })
})

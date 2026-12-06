import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  scopes: [] as string[],
  events: [] as Array<{ text: string; at: Date; outcome: string }>,
  entries: [] as Array<{ id: string; name: string; kind: string; status: string; created_at: Date; effective_until: Date | null; audience: string }>,
  pieces: [] as Array<Record<string, unknown>>,
}))

vi.mock('./loaders', () => ({
  loadQuestionEvents: async () => h.events,
  loadEntries: async (_acc: string, scope: string) => { h.scopes.push(`entries:${scope}`); return h.entries.filter((e) => scope === 'all' || ['customer', 'both'].includes(e.audience)) },
  loadPieces: async (_acc: string, scope: string) => { h.scopes.push(`pieces:${scope}`); return h.pieces.filter((p) => scope === 'all' || p.audience !== 'internal') },
  loadCitedEntryIds: async () => new Set<string>(),
  countWrongAnswerFlags: async () => 0,
}))

import { buildKnowledgeInsights, maskClusters } from './insights'
import { clusterQuestions } from './cluster'

const w = { accountId: 'acc', from: new Date(0), to: new Date(10) }
const now = new Date('2026-12-01T00:00:00Z')
const old = new Date('2025-01-01T00:00:00Z')

beforeEach(() => { h.scopes = []; h.events = []; h.entries = []; h.pieces = [] })

describe('personal details in the questions it shows', () => {
  it('masks labels and examples of a gap, and the topic health labels', async () => {
    const at = new Date(5)
    h.events = [
      { text: 'Fee for Mr Anil Kumar 9876543210?', at, outcome: 'weak' },
      { text: 'Fee for Mr Anil Kumar 9876543210?', at, outcome: 'weak' },
      { text: 'fee for Mr Anil Kumar 9123456789', at, outcome: 'handover' },
    ]
    const r = await buildKnowledgeInsights(w, now)
    const shown = JSON.stringify(r.gaps) + JSON.stringify(r.health)
    expect(shown).not.toMatch(/9876543210|9123456789|Anil|Kumar/)
    expect(r.gaps[0].label).toContain('[phone]')
  })

  it('maskClusters leaves a clean question alone and caps a very long one', () => {
    const [c] = clusterQuestions([{ text: 'What is the MBA fee?', at: new Date(1), outcome: 'weak' }])
    expect(maskClusters([c])[0].label).toBe('What is the MBA fee?')
    const long = { ...c, label: 'x'.repeat(500) }
    expect(maskClusters([long])[0].label.length).toBeLessThanOrEqual(200)
  })

  it('does not list an example that only differs by the masked part as a separate example', () => {
    const c = { label: 'fee 9876543210', examples: ['fee 9123456789', 'fee 9000000000', 'what is fee'], total: 4, answered: 0, weak: 4, handovers: 0, last_asked: new Date(1), reasons: [] }
    expect(maskClusters([c])[0].examples).toEqual(['what is fee'])
  })
})

describe('staff-only entries and the audience of the viewer', () => {
  const entry = (id: string, audience: string) => ({ id, name: `Entry ${id}`, kind: 'text', status: 'ready', created_at: old, effective_until: new Date('2026-12-03T00:00:00Z'), audience })
  const piece = (id: string, audience: string, body: string) => ({ entryId: id, entryName: `Entry ${id}`, kind: 'qa', subject: 'What is the MBA course fee', body, audience })

  beforeEach(() => {
    h.entries = [entry('a', 'customer'), entry('b', 'internal'), entry('c', 'both')]
    h.pieces = [
      piece('a', 'customer', 'Fee is Rs 10,400'),
      piece('b', 'internal', 'Fee is Rs 12,000 (supplier margin note)'),
    ]
  })

  it('by default (a supervisor) names no staff-only entry and shows none of its text', async () => {
    const r = await buildKnowledgeInsights(w, now)
    expect(h.scopes).toEqual(['entries:customer', 'pieces:customer'])
    const shown = JSON.stringify(r)
    expect(shown).not.toContain('Entry b')
    expect(shown).not.toContain('supplier margin')
    expect(r.expiring.map((e) => e.id).sort()).toEqual(['a', 'c'])
    expect(r.disagreements).toEqual([])
  })

  it('an admin sees every entry, including the pair that disagrees across audiences', async () => {
    const r = await buildKnowledgeInsights(w, now, 'all')
    expect(h.scopes).toEqual(['entries:all', 'pieces:all'])
    expect(r.expiring.map((e) => e.id).sort()).toEqual(['a', 'b', 'c'])
    expect(r.disagreements).toHaveLength(1)
    expect(JSON.stringify(r.disagreements)).toContain('supplier margin')
  })
})
